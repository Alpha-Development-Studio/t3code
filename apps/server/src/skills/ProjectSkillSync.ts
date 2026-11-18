// @effect-diagnostics nodeBuiltinImport:off - sha256 over the copied skill tree.
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import { badArgument, type PlatformError } from "effect/PlatformError";
import * as Schema from "effect/Schema";
import { PROJECT_SKILLS_DIRECTORY } from "./SkillCatalog.ts";

/**
 * Opt-in switch. Materializing writes into the project's own provider folders, so it stays off
 * unless the user asks for it.
 */
export const PROJECT_SKILL_SYNC_ENV = "T3_SYNC_PROJECT_SKILLS";

/** Where each harness looks for project skills that are not the shared `.agents/skills` folder. */
const PROJECT_SKILL_TARGETS: ReadonlyMap<string, string> = new Map([
  ["claudeAgent", ".claude/skills"],
  ["opencode", ".opencode/skills"],
]);

const isProjectSkillSyncEnabled = (environment: NodeJS.ProcessEnv): boolean =>
  environment[PROJECT_SKILL_SYNC_ENV] === "1";

const MANIFEST = ".t3-managed.json";

/**
 * A managed name must be one path segment. This also rejects names Windows would normalize into
 * something else, such as trailing dots or spaces and drive/stream colons.
 */
const isSafeSkillName = (name: string): boolean =>
  name !== "" &&
  name !== "." &&
  name !== ".." &&
  !name.includes("/") &&
  !name.includes("\\") &&
  !name.includes("\0") &&
  !name.includes(":") &&
  !name.endsWith(".") &&
  !name.endsWith(" ");

const ManagedSkill = Schema.Struct({
  name: Schema.String,
  digest: Schema.String,
});
const Manifest = Schema.Struct({
  version: Schema.Literal(2),
  skills: Schema.Array(ManagedSkill),
});
const ManifestJson = Schema.fromJsonString(Manifest);
const decodeManifest = Schema.decodeUnknownOption(ManifestJson);
const encodeManifest = Schema.encodeSync(Schema.fromJsonString(Manifest));

const JOURNAL = "journal.json";
const NEXT = "next";
const PREVIOUS = "previous";
const TRANSACTION_PREFIX = ".t3-sync-txn-";
const Journal = Schema.Struct({
  version: Schema.Literal(1),
  skill: Schema.String,
  digest: Schema.String,
});
const JournalJson = Schema.fromJsonString(Journal);
const decodeJournal = Schema.decodeUnknownOption(JournalJson);
const encodeJournal = Schema.encodeSync(JournalJson);

export interface ProjectSkillSyncFailure {
  readonly operation: "copy" | "remove" | "manifest" | "recovery";
  readonly skill?: string;
  readonly message: string;
}

export interface ProjectSkillSyncReport {
  readonly status: "disabled" | "native" | "no-source" | "synced" | "failed";
  readonly target?: string;
  readonly synced: ReadonlyArray<string>;
  readonly conflicts: ReadonlyArray<string>;
  readonly failures?: ReadonlyArray<ProjectSkillSyncFailure>;
}

export interface ProjectSkillSyncInput {
  readonly cwd: string;
  readonly driver: string;
  readonly environment: NodeJS.ProcessEnv;
}

const EMPTY: ProjectSkillSyncReport = { status: "disabled", synced: [], conflicts: [] };

const syncLocks = new Map<string, { semaphore: Semaphore.Semaphore; users: number }>();

const withWorkspaceSyncLock = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    const lock = syncLocks.get(cwd) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 };
    syncLocks.set(cwd, lock);
    lock.users++;
    return lock.semaphore.withPermit(effect).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          lock.users--;
          if (lock.users === 0) syncLocks.delete(cwd);
        }),
      ),
    );
  });

const recordFailure = (
  failures: ProjectSkillSyncFailure[],
  operation: ProjectSkillSyncFailure["operation"],
  error: PlatformError,
  skill?: string,
) => {
  failures.push({ operation, ...(skill === undefined ? {} : { skill }), message: error.message });
};

const readManifest = Effect.fnUntraced(function* (target: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const contents = yield* fs
    .readFileString(path.join(target, MANIFEST))
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
  if (contents === undefined) return { managed: new Map<string, string>(), unsafe: false };
  // A hand-edited or older manifest is ignored rather than trusted for destructive writes. Its
  // copies therefore remain unowned and are treated as conflicts instead of being updated.
  return Option.match(decodeManifest(contents), {
    onNone: () => ({ managed: new Map<string, string>(), unsafe: false }),
    onSome: (manifest) => {
      const managed = new Map<string, string>();
      for (const skill of manifest.skills) {
        if (skill.name === "") continue;
        // Names that escape the target are never ones we wrote, so refuse the whole manifest
        // instead of letting a hand-edited entry address a path outside it.
        if (!isSafeSkillName(skill.name)) return { managed, unsafe: true };
        managed.set(skill.name, skill.digest);
      }
      return { managed, unsafe: false };
    },
  });
});

const writeManifest = Effect.fnUntraced(function* (
  target: string,
  managed: ReadonlyMap<string, string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const targetExists = yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false));
  if (!targetExists && managed.size === 0) return;
  yield* fs.makeDirectory(target, { recursive: true });
  const skills = [...managed]
    .map(([name, digest]) => ({ name, digest }))
    .sort((left, right) => left.name.localeCompare(right.name));
  const manifest = encodeManifest({ version: 2 as const, skills });
  const destination = path.join(target, MANIFEST);
  const temporary = path.join(target, `.${MANIFEST}.${NodeCrypto.randomUUID()}.tmp`);
  yield* Effect.gen(function* () {
    yield* fs.writeFileString(temporary, `${manifest}\n`);
    yield* fs.rename(temporary, destination);
  }).pipe(Effect.ensuring(fs.remove(temporary, { force: true }).pipe(Effect.ignore)));
});

const writeJournal = Effect.fnUntraced(function* (
  transaction: string,
  skill: string,
  digest: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.writeFileString(
    path.join(transaction, JOURNAL),
    `${encodeJournal({ version: 1 as const, skill, digest })}\n`,
  );
});

/**
 * Symlinks and special files are rejected rather than followed: a skill must not pull in content
 * from outside its folder, and a link cycle must not be able to hang the walk.
 */
const unsupportedTreeEntry = (method: "copyTree" | "treeDigest"): PlatformError =>
  badArgument({
    module: "ProjectSkillSync",
    method,
    description:
      "Skill trees may contain only regular files and directories; symbolic links and special files are not supported.",
  });

/** A deterministic digest of every file and directory a copied skill contains. */
const treeDigest = Effect.fnUntraced(function* (
  root: string,
): Effect.fn.Return<string, PlatformError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hash = NodeCrypto.createHash("sha256");
  if ((yield* fs.lstat(root)).type !== "Directory") {
    return yield* unsupportedTreeEntry("treeDigest");
  }
  const visit = Effect.fnUntraced(function* (
    directory: string,
    relative: string,
  ): Effect.fn.Return<void, PlatformError, FileSystem.FileSystem | Path.Path> {
    for (const entry of [...(yield* fs.readDirectory(directory))].sort()) {
      const source = path.join(directory, entry);
      const child = relative === "" ? entry : `${relative}/${entry}`;
      const stat = yield* fs.lstat(source);
      if (stat.type === "Directory") {
        hash.update(`D\0${child}\0`);
        yield* visit(source, child);
      } else if (stat.type === "File") {
        const bytes = yield* fs.readFile(source);
        hash.update(`F\0${child}\0${bytes.byteLength}\0`);
        hash.update(bytes);
      } else {
        return yield* unsupportedTreeEntry("treeDigest");
      }
    }
  });
  yield* visit(root, "");
  return hash.digest("hex");
});

/** Copies a skill folder, including any scripts or references beside SKILL.md. */
const copyTree = Effect.fnUntraced(function* (
  from: string,
  to: string,
): Effect.fn.Return<void, PlatformError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if ((yield* fs.lstat(from)).type !== "Directory") {
    return yield* unsupportedTreeEntry("copyTree");
  }
  yield* fs.makeDirectory(to, { recursive: true });
  for (const entry of yield* fs.readDirectory(from)) {
    const source = path.join(from, entry);
    const destination = path.join(to, entry);
    const stat = yield* fs.lstat(source);
    if (stat.type === "Directory") yield* copyTree(source, destination);
    else if (stat.type === "File") yield* fs.copyFile(source, destination);
    else return yield* unsupportedTreeEntry("copyTree");
  }
});

/** Publishes a staged tree from a transaction, keeping the previous copy until the caller commits. */
const publishTree = Effect.fnUntraced(function* (
  transaction: string,
  temporary: string,
  destination: string,
): Effect.fn.Return<void, PlatformError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const destinationExists = yield* fs.exists(destination).pipe(Effect.orElseSucceed(() => true));
  if (!destinationExists) {
    yield* fs
      .rename(temporary, destination)
      .pipe(
        Effect.tapError(() =>
          fs.remove(transaction, { recursive: true, force: true }).pipe(Effect.ignore),
        ),
      );
    return;
  }

  const previous = path.join(transaction, PREVIOUS);
  yield* fs
    .rename(destination, previous)
    .pipe(
      Effect.tapError(() =>
        fs.remove(transaction, { recursive: true, force: true }).pipe(Effect.ignore),
      ),
    );
  yield* fs.rename(temporary, destination).pipe(
    Effect.tapError(() =>
      fs.rename(previous, destination).pipe(
        Effect.match({
          // The copy is still in the transaction when restore fails; leave it for recovery.
          onFailure: () => Effect.void,
          onSuccess: () =>
            fs.remove(transaction, { recursive: true, force: true }).pipe(Effect.ignore),
        }),
      ),
    ),
  );
});

const materializeSkill = Effect.fnUntraced(function* (
  skill: string,
  source: string,
  destination: string,
  target: string,
): Effect.fn.Return<
  { readonly digest: string; readonly transaction: string },
  PlatformError,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const transaction = path.join(target, `${TRANSACTION_PREFIX}${NodeCrypto.randomUUID()}`);
  const temporary = path.join(transaction, NEXT);
  const prepared = yield* Effect.result(
    Effect.gen(function* () {
      yield* copyTree(source, temporary);
      const digest = yield* treeDigest(temporary);
      yield* writeJournal(transaction, skill, digest);
      return digest;
    }),
  );
  if (Result.isFailure(prepared)) {
    yield* fs.remove(transaction, { recursive: true, force: true }).pipe(Effect.ignore);
    return yield* prepared.failure;
  }

  const published = yield* Effect.result(publishTree(transaction, temporary, destination));
  if (Result.isFailure(published)) return yield* published.failure;
  return { digest: prepared.success, transaction };
});

/** Finishes or rolls back swaps left behind by a process crash before the next sync. */
const recoverTransactions = Effect.fnUntraced(function* (
  target: string,
  managed: Map<string, string>,
  failures: ProjectSkillSyncFailure[],
): Effect.fn.Return<boolean, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fs
    .readDirectory(target)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  let failed = false;

  for (const entry of entries.filter((name) => name.startsWith(TRANSACTION_PREFIX)).sort()) {
    const transaction = path.join(target, entry);
    const contents = yield* fs.readFileString(path.join(transaction, JOURNAL)).pipe(Effect.option);
    if (Option.isNone(contents)) {
      yield* fs.remove(transaction, { recursive: true, force: true }).pipe(Effect.ignore);
      continue;
    }
    const journal = Option.match(decodeJournal(contents.value), {
      onNone: () => undefined,
      onSome: (value) => value,
    });
    if (
      journal === undefined ||
      !isSafeSkillName(journal.skill) ||
      !/^[a-f0-9]{64}$/.test(journal.digest)
    ) {
      yield* fs.remove(transaction, { recursive: true, force: true }).pipe(Effect.ignore);
      continue;
    }

    const destination = path.join(target, journal.skill);
    const current = yield* treeDigest(destination).pipe(Effect.option);
    if (Option.isSome(current) && current.value === journal.digest) {
      managed.set(journal.skill, journal.digest);
      yield* fs.remove(transaction, { recursive: true, force: true }).pipe(Effect.ignore);
      continue;
    }

    const destinationExists = yield* fs.exists(destination).pipe(Effect.orElseSucceed(() => true));
    const previous = path.join(transaction, PREVIOUS);
    const previousExists = yield* fs.exists(previous).pipe(Effect.orElseSucceed(() => false));
    if (!destinationExists && previousExists) {
      const restored = yield* fs.rename(previous, destination).pipe(
        Effect.as(true),
        Effect.catch((error) => {
          recordFailure(failures, "recovery", error, journal.skill);
          return Effect.succeed(false);
        }),
      );
      if (!restored) {
        failed = true;
        continue;
      }
    }
    yield* fs.remove(transaction, { recursive: true, force: true }).pipe(Effect.ignore);
  }

  return failed;
});

/** Skills already sitting in the provider's own project folder, so its loader resolves them. */
export const materializedProjectSkillNames = Effect.fn("materializedProjectSkillNames")(
  function* (input: {
    readonly cwd: string;
    readonly driver: string;
  }): Effect.fn.Return<ReadonlySet<string>, never, FileSystem.FileSystem | Path.Path> {
    const relativeTarget = PROJECT_SKILL_TARGETS.get(input.driver);
    if (relativeTarget === undefined) return new Set<string>();
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const target = path.join(input.cwd, relativeTarget);
    const entries = yield* fs
      .readDirectory(target)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const names = yield* Effect.filter(entries, (entry) =>
      fs.exists(path.join(target, entry, "SKILL.md")).pipe(Effect.orElseSucceed(() => false)),
    );
    return new Set(names);
  },
);

/**
 * Copies shared skills into the harness folder. Conflicting copies are preserved and reported;
 * tracked copies are updated or removed only while their recorded digest still matches.
 */
const syncProjectSkillsLocked = Effect.fn("syncProjectSkills.locked")(function* (
  input: ProjectSkillSyncInput,
): Effect.fn.Return<ProjectSkillSyncReport, never, FileSystem.FileSystem | Path.Path> {
  const relativeTarget = PROJECT_SKILL_TARGETS.get(input.driver);
  if (relativeTarget === undefined) return { status: "native", synced: [], conflicts: [] };
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const source = path.join(input.cwd, PROJECT_SKILLS_DIRECTORY);
  const target = path.join(input.cwd, relativeTarget);
  const failures: ProjectSkillSyncFailure[] = [];
  const entries = yield* fs.readDirectory(source).pipe(Effect.option);
  if (Option.isNone(entries)) {
    // A missing source means every shared skill was deleted; an unreadable one is not evidence.
    const sourceExists = yield* fs.exists(source).pipe(Effect.orElseSucceed(() => true));
    if (sourceExists) return { status: "no-source", target, synced: [], conflicts: [] };
  }
  const skillDirectories = Option.isNone(entries) ? ([] as ReadonlyArray<string>) : entries.value;
  const skills = yield* Effect.filter(skillDirectories, (entry) =>
    fs.exists(path.join(source, entry, "SKILL.md")).pipe(Effect.orElseSucceed(() => false)),
  );

  const managedResult = yield* Effect.result(readManifest(target));
  if (Result.isFailure(managedResult)) {
    recordFailure(failures, "manifest", managedResult.failure);
    // Without the previous tracking data we cannot tell a managed copy from a user edit.
    return { status: "failed", target, synced: [], conflicts: [], failures };
  }
  if (managedResult.success.unsafe) {
    failures.push({
      operation: "manifest",
      message: "The managed manifest contains a skill name outside the target folder.",
    });
    return { status: "failed", target, synced: [], conflicts: [], failures };
  }
  const managed = managedResult.success.managed;
  const recoveryFailed = yield* recoverTransactions(target, managed, failures);
  if (recoveryFailed) {
    return { status: "failed", target, synced: [], conflicts: [], failures };
  }

  const synced: string[] = [];
  const conflicts: string[] = [];
  const transactions: string[] = [];

  for (const name of [...managed.keys()].sort()) {
    if (skills.includes(name)) continue;
    const destination = path.join(target, name);
    const current = yield* treeDigest(destination).pipe(Effect.option);
    if (Option.isNone(current)) {
      const destinationExists = yield* fs
        .exists(destination)
        .pipe(Effect.orElseSucceed(() => true));
      if (destinationExists) {
        conflicts.push(name);
        continue;
      }
      managed.delete(name);
      continue;
    }
    if (current.value !== managed.get(name)) {
      conflicts.push(name);
      continue;
    }
    const removed = yield* fs.remove(destination, { recursive: true, force: true }).pipe(
      Effect.as(true),
      Effect.catch((error) => {
        recordFailure(failures, "remove", error, name);
        return Effect.succeed(false);
      }),
    );
    // Keep a failed entry so a later sync retries instead of forgetting the copy.
    if (removed) managed.delete(name);
  }

  for (const name of [...skills].sort()) {
    const destination = path.join(target, name);
    const destinationExists = yield* fs.exists(destination).pipe(Effect.orElseSucceed(() => true));
    if (destinationExists) {
      const expected = managed.get(name);
      const current = yield* treeDigest(destination).pipe(Effect.option);
      if (expected === undefined || Option.isNone(current) || current.value !== expected) {
        conflicts.push(name);
        continue;
      }
    }
    const materialized = yield* materializeSkill(
      name,
      path.join(source, name),
      destination,
      target,
    ).pipe(
      Effect.match({
        onFailure: (error) => {
          recordFailure(failures, "copy", error, name);
          return undefined;
        },
        onSuccess: (value) => value,
      }),
    );
    if (materialized === undefined) continue;
    managed.set(name, materialized.digest);
    synced.push(name);
    transactions.push(materialized.transaction);
  }

  const manifestWritten = yield* writeManifest(target, managed).pipe(
    Effect.as(true),
    Effect.catch((error) => {
      recordFailure(failures, "manifest", error);
      return Effect.succeed(false);
    }),
  );
  if (manifestWritten) {
    // A transaction is the recovery record until its digest is durable in the manifest.
    for (const transaction of transactions) {
      yield* fs.remove(transaction, { recursive: true, force: true }).pipe(Effect.ignore);
    }
  }

  const status: ProjectSkillSyncReport["status"] =
    failures.length > 0 ? "failed" : skills.length === 0 ? "no-source" : "synced";
  return {
    status,
    target,
    synced,
    conflicts,
    ...(failures.length === 0 ? {} : { failures }),
  };
});

const syncProjectSkillsUnlogged = Effect.fn("syncProjectSkills")(function* (
  input: ProjectSkillSyncInput,
): Effect.fn.Return<ProjectSkillSyncReport, never, FileSystem.FileSystem | Path.Path> {
  if (!isProjectSkillSyncEnabled(input.environment)) return EMPTY;
  if (PROJECT_SKILL_TARGETS.get(input.driver) === undefined) {
    return { status: "native", synced: [], conflicts: [] };
  }
  const path = yield* Path.Path;
  return yield* withWorkspaceSyncLock(path.resolve(input.cwd), syncProjectSkillsLocked(input));
});

/** Runs the sync and logs conflicts or filesystem failures that need attention. */
export const syncProjectSkills = (input: ProjectSkillSyncInput) =>
  syncProjectSkillsUnlogged(input).pipe(
    Effect.tap((report) =>
      Effect.gen(function* () {
        if (report.conflicts.length > 0) {
          yield* Effect.logWarning("Project skill sync left conflicting copies untouched.", {
            cwd: input.cwd,
            driver: input.driver,
            target: report.target,
            conflicts: report.conflicts,
          });
        }
        if ((report.failures?.length ?? 0) > 0) {
          yield* Effect.logWarning("Project skill sync could not update some copies.", {
            cwd: input.cwd,
            driver: input.driver,
            target: report.target,
            failures: report.failures,
          });
        }
      }),
    ),
  );
