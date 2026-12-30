import { readdirSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../infrastructure/database.js";
import { runtimePaths } from "../../infrastructure/runtime.js";
import { agentConversations, assets, generationOutputs, generationRecords, generationReferenceAssets, projects, promptFavorites, referenceOrigins } from "../../infrastructure/schema.js";

type CleanupRequest =
  | { kind: "gallery" | "canvas"; ids: string[] }
  | { kind: "orphan"; id: string; canvasIds?: string[] }
  | { kind: "purge" };

export function cleanupAssets(request: CleanupRequest) {
  // A savepoint release is not a commit. The caller must not be able to roll back an unlink.
  if (db.$client.inTransaction) throw new Error("Asset cleanup requires its own transaction.");
  const { deletedOutputIds, rows, reason } = db.transaction(() => {
    const canvas = canvasReferences(request.kind === "orphan" ? request.canvasIds : undefined);
    const outputs = removeOutputs(request, canvas);
    const ids = request.kind === "purge" ? "all"
      : request.kind === "orphan" ? [request.id]
      : outputs.flatMap((row) => row.assetId ? [row.assetId] : []);
    return {
      deletedOutputIds: outputs.map((row) => row.id),
      ...removeUnusedRows(ids, canvas)
    };
  }, { behavior: "immediate" });

  const files = unlinkCommittedAssets(rows);
  return { deletedOutputIds, reason, ...files };
}

function idList(ids: string[]) {
  return sql`(select value from json_each(${JSON.stringify(ids)}))`;
}

function canvasReferences(clientIds: string[] = []) {
  const canvas = new Set(clientIds.map(localId));
  for (const row of db.select({ json: projects.snapshotJson }).from(projects).all()) {
    if (!collectCanvasReferences(row.json, canvas)) return undefined;
  }
  return canvas;
}

function removeOutputs(request: CleanupRequest, canvas: Set<string> | undefined) {
  if (request.kind === "orphan" || request.kind === "purge") return [];
  const sync = request.kind === "canvas";
  const ids = sync ? request.ids.filter((id) => canvas && !canvas.has(id)) : request.ids;
  if (!ids.length) return [];
  const column = sync ? generationOutputs.assetId : generationOutputs.id;
  const selected = and(eq(generationOutputs.status, "succeeded"), inArray(column, idList(ids)));
  // Keep only the link needed to trace a reference through a removed output.
  db.run(sql`
    insert into ${referenceOrigins} (asset_id, generation_id)
    select asset_id, generation_id from ${generationOutputs}
    where ${selected}
      and (asset_id in (select asset_id from ${generationReferenceAssets})
        or asset_id in (select reference_asset_id from ${generationRecords} where reference_asset_id is not null))
      and (generation_id in (select generation_id from ${generationReferenceAssets})
        or generation_id in (select id from ${generationRecords} where reference_asset_id is not null))
    on conflict(asset_id) do nothing
  `);
  return db.delete(generationOutputs).where(selected)
    .returning({ id: generationOutputs.id, assetId: generationOutputs.assetId }).all();
}

function pathKey(path: string): string {
  return resolve(runtimePaths.dataDir, path).toLowerCase();
}

function removeUnusedRows(ids: string[] | "all", canvas: Set<string> | undefined) {
  if (!canvas) return { rows: [], reason: "canvas_reference" as const };
  if (!ids.length) return { rows: [], reason: "not_found" as const };
  const candidates = db.select({
    id: assets.id, relativePath: assets.relativePath, provider: assets.cloudProvider, status: assets.cloudStatus
  }).from(assets).where(ids === "all" ? undefined : inArray(assets.id, idList(ids))).all();
  if (!candidates.length) return { rows: [], reason: "not_found" as const };

  const offCanvas = candidates.filter((row) => !canvas.has(row.id));
  if (!offCanvas.length) return { rows: [], reason: "canvas_reference" as const };

  const unused = new Set<string>();
  for (const row of offCanvas) {
    if (row.provider || row.status || !/^[a-zA-Z0-9_-]+$/u.test(row.id)) continue;
    if (dirname(resolve(runtimePaths.dataDir, row.relativePath)) === runtimePaths.assetsDir) unused.add(row.id);
  }
  if (unused.size) excludeDatabaseReferences(unused);
  if (unused.size) {
    const owners = db.select({ id: assets.id, path: assets.relativePath }).from(assets).all();
    const retained = new Set(owners.filter((row) => !unused.has(row.id)).map((row) => pathKey(row.path)));
    for (const row of offCanvas) if (retained.has(pathKey(row.relativePath))) unused.delete(row.id);
  }

  const rows = unused.size && isLocalDirectory(runtimePaths.assetsDir)
    ? db.delete(assets).where(inArray(assets.id, idList([...unused]))).returning().all()
    : [];
  return { rows, reason: "database_reference" as const };
}

function unlinkCommittedAssets(rows: (typeof assets.$inferSelect)[]) {
  const deletedAssetIds: string[] = [];
  let deletedFileCount = 0;
  if (rows.length) {
    db.transaction(() => {
      const owners = db.select({ id: assets.id, path: assets.relativePath }).from(assets).all();
      const retained = new Set(owners.map((row) => pathKey(row.path)));
      const current = new Set(owners.map((row) => row.id));
      const local = isLocalDirectory(runtimePaths.assetsDir);
      for (const row of rows) {
        if (current.has(row.id)) continue;
        if (!local || retained.has(pathKey(row.relativePath))) {
          db.insert(assets).values(row).run();
          continue;
        }
        try {
          unlinkSync(resolve(runtimePaths.dataDir, row.relativePath));
          deletedFileCount++;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            db.insert(assets).values(row).run();
            continue;
          }
        }
        deletedAssetIds.push(row.id);
      }
    }, { behavior: "immediate" });
    if (deletedAssetIds.length) removePreviews(new Set(deletedAssetIds));
  }
  return { deletedAssetIds, deletedFileCount };
}

function excludeDatabaseReferences(unused: Set<string>): void {
  const list = idList([...unused]);
  const references = db.all<{ id: string }>(sql`
    select ${generationOutputs.assetId} as id from ${generationOutputs} where ${generationOutputs.assetId} in ${list}
    union all
    select ${generationReferenceAssets.assetId} from ${generationReferenceAssets} where ${generationReferenceAssets.assetId} in ${list}
    union all
    select ${generationRecords.referenceAssetId} from ${generationRecords} where ${generationRecords.referenceAssetId} in ${list}
  `);
  for (const row of references) unused.delete(row.id);
  if (!unused.size) return;
  for (const row of db.select({ url: promptFavorites.assetUrl }).from(promptFavorites).all()) {
    unused.delete(localId(row.url));
  }
  for (const row of db.select({ messages: agentConversations.messagesJson, context: agentConversations.contextJson })
    .from(agentConversations).all()) {
    for (const json of [row.messages, row.context]) {
      if (!unused.size) return;
      try {
        JSON.parse(json, (_, value) => {
          if (typeof value === "string") {
            for (const token of decodePercentEncodedAscii(value).matchAll(/[a-zA-Z0-9_-]+/gu)) unused.delete(token[0]);
          }
          return value;
        });
      } catch {
        unused.clear();
        return;
      }
    }
  }
}

function collectCanvasReferences(json: string, ids: Set<string>): boolean {
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(json);
  } catch {
    return false;
  }
  if (snapshot === null) return true;
  if (!isRecord(snapshot)) return false;
  const stores = [snapshot.store, isRecord(snapshot.document) ? snapshot.document.store : undefined]
    .filter((store) => store !== undefined);
  return stores.length > 0 && stores.every((store) => isRecord(store) && collectStoreReferences(store, ids));
}

function collectStoreReferences(store: Record<string, unknown>, ids: Set<string>): boolean {
  for (const [id, shape] of Object.entries(store)) {
    if (!isRecord(shape)) return false;
    if (id.startsWith("shape:") && (shape.typeName !== "shape" || typeof shape.type !== "string")) return false;
    if (shape.typeName !== "shape" || shape.type !== "image") continue;
    if (!isRecord(shape.props)) return false;
    const key = shape.props.assetId;
    ids.add(localId(shape.props.url));
    if (isRecord(shape.meta)) ids.add(localId(shape.meta.localAssetId));
    if (typeof key !== "string") continue;
    ids.add(localId(key));
    const asset = store[key] ?? store[`asset:${key}`];
    if (!isRecord(asset)) continue;
    if (isRecord(asset.meta)) ids.add(localId(asset.meta.localAssetId));
    if (isRecord(asset.props)) {
      ids.add(localId(asset.props.src));
      ids.add(localId(asset.props.assetId));
    }
  }
  return true;
}

function localId(value: unknown): string {
  if (typeof value !== "string") return "";
  const decoded = decodePercentEncodedAscii(value.trim());
  const match = /\/api\/assets\/([^/?#]+)/u.exec(decoded);
  return match?.[1] ?? decoded.replace(/^asset:/u, "");
}

function decodePercentEncodedAscii(text: string): string {
  return text.replace(/%([\da-f]{2})/giu, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function isLocalDirectory(path: string): boolean {
  try {
    return !relative(path, realpathSync(path));
  } catch {
    return false;
  }
}

function removePreviews(ids: Set<string>): void {
  const dir = runtimePaths.assetPreviewsDir;
  if (!isLocalDirectory(dir)) return;
  try {
    for (const name of readdirSync(dir)) {
      const match = /^(.+?)-\d+(?:-[a-f0-9]{64})?\.webp$/u.exec(name);
      if (match && ids.has(match[1])) rmSync(join(dir, name), { force: true });
    }
  } catch {
    return;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
