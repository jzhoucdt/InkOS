import Dexie from 'dexie';

const dirtyByDatabase = new WeakMap<Dexie, boolean>();
const revisionByDatabase = new WeakMap<Dexie, number>();
const databasesByName = new Map<string, Set<Dexie>>();
const registeredDatabases = new WeakSet<Dexie>();

function recordMutation(db: Dexie): void {
  dirtyByDatabase.set(db, true);
  revisionByDatabase.set(db, (revisionByDatabase.get(db) ?? 0) + 1);
}

Dexie.on('storagemutated', (parts) => {
  for (const name of Object.keys(parts)) {
    const match = /^idb:\/\/([^/]+)\/syncOpsV2\//.exec(name);
    if (!match) continue;
    for (const db of databasesByName.get(match[1]) ?? []) recordMutation(db);
  }
});

export function registerSyncOpsDirtyTracking(db: Dexie): void {
  dirtyByDatabase.set(db, true);
  revisionByDatabase.set(db, revisionByDatabase.get(db) ?? 0);
  const attach = () => {
    const databases = databasesByName.get(db.name) ?? new Set<Dexie>();
    databases.add(db);
    databasesByName.set(db.name, databases);
  };
  attach();
  if (registeredDatabases.has(db)) return;
  registeredDatabases.add(db);
  db.use({
    stack: 'dbcore',
    name: 'syncOpsDirty',
    level: 20,
    create(core) {
      return {
        ...core,
        table(tableName) {
          const table = core.table(tableName);
          if (tableName !== 'syncOpsV2') return table;
          return {
            ...table,
            mutate(request) {
              return table.mutate(request).then((result) => {
                recordMutation(db);
                return result;
              });
            },
          };
        },
      };
    },
  });
  db.on('ready', () => {
    attach();
    recordMutation(db);
  });
  db.on('close', () => {
    const databases = databasesByName.get(db.name);
    databases?.delete(db);
    if (databases?.size === 0) databasesByName.delete(db.name);
  });
}

export function markSyncOpsDirty(db: Dexie): void {
  recordMutation(db);
}

export function getSyncOpsRevision(db: Dexie): number {
  return revisionByDatabase.get(db) ?? 0;
}

export function consumeSyncOpsDirty(db: Dexie): boolean {
  const dirty = dirtyByDatabase.get(db) ?? true;
  dirtyByDatabase.set(db, false);
  return dirty;
}
