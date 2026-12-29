import type { Observation } from "./apple";
import type { Archive } from "./builds";
import type { AppleObserver } from "./config";
import type { Store } from "./store";
import { compareVersions, parseVersion, sameRepository, type NoteEntry, type NoteWrite } from "./validation";

type Build = Pick<Archive["snapshot"], "version" | "number" | "included" | "variant">;
export type Edition = NoteWrite & Build & { actor: string; at: string; revision: number; launches: NoteEntry[] };
type Channel = "internal" | "beta" | "store";
type Note = Pick<NoteEntry, "sourceId" | "featureId" | "highlights"> & { text: string };
export type Publication = Pick<Edition, "version" | "number" | "snapshotId" | "revision"> & {
  appleBuildId: string; channel: Channel; releasedAt: string; delta: Note[]; versionNotes: Note[]; storeNotes?: Note[];
};

export function compareBuilds(a: Pick<Build, "version" | "number">, b: Pick<Build, "version" | "number">) {
  return compareVersions(parseVersion("v" + a.version)!, parseVersion("v" + b.version)!) || Number(a.number) - Number(b.number);
}

/** Bind pending introductions to this edition. Later edits, including on another run, cannot change it. */
export function prepareEdition(snapshot: Archive["snapshot"], write: NoteWrite, edits: Edition[], actor: string, at: string) {
  const { included, declared, version, number, variant } = snapshot;
  const prior = new Map(edits.map(edit => [edit.snapshotId, edit]));
  const sources = new Map(edits.flatMap(e => e.entries.map(n => [n.sourceId, n.featureId] as const)));
  for (const entry of write.entries) {
    if ((entry.featureId && !declared.includes(entry.featureId)) ||
        (sources.has(entry.sourceId) && sources.get(entry.sourceId) !== entry.featureId)) return null;
  }
  const pending = new Map<string, NoteEntry>();
  const collect = (entries: NoteEntry[]) => {
    for (const entry of entries) {
      if (!entry.featureId || !entry.summary) continue;
      if (entry.approved) pending.set(entry.featureId, entry);
      else pending.delete(entry.featureId);
    }
  };
  for (const edit of [...prior.values()].sort(compareBuilds)) {
    if (compareBuilds(edit, snapshot) < 0) collect(edit.entries);
  }
  collect(write.entries);
  // Never carry testing instructions from an older build.
  const launches = [...pending.values()].filter(n => included.includes(n.featureId!))
    .map(({ sourceId, featureId, summary, approved, highlights }) => ({ sourceId, featureId, summary, approved, highlights }));
  return { ...write, included, version, number, variant, actor, at, revision: write.expectedRevision + 1, launches };
}

/** Deltas belong to audiences. Store promotion of a beta is not a second public introduction. */
export function notesFor(edit: Edition, channel: Channel, publications: Publication[]) {
  const internal = channel === "internal";
  if (edit.variant === "dev" || (!internal && edit.variant !== "distribution")) return null;
  const eligible = (n: { featureId?: string }) => !n.featureId || edit.included.includes(n.featureId);
  const audience = publications.filter(p => (p.channel === "internal") === internal);
  const earlier = audience.filter(p => compareBuilds(p, edit) <= 0).sort(compareBuilds);
  const seen = new Set(audience.flatMap(p => p.delta.map(n => n.sourceId)));
  const introduced = new Set(audience.flatMap(p => p.delta.map(n => n.featureId)));
  const entries = edit.entries.filter(n => eligible(n) && ((internal && n.testing) || (!n.featureId && n.approved)));
  for (const launch of edit.launches) {
    if (!introduced.has(launch.featureId) && !entries.some(n => n.sourceId === launch.sourceId)) entries.push(launch);
  }
  const delta: Note[] = [];
  for (const { sourceId, featureId, highlights, testing, summary, approved } of entries) {
    const text = internal ? testing ?? (approved ? summary : undefined) : summary;
    if (text && !seen.has(sourceId)) delta.push({ sourceId, featureId, text, highlights });
  }
  const since = (rows: Publication[]) => [...rows.flatMap(p => p.delta).filter(eligible), ...delta];
  const versionNotes = since(earlier.filter(p => p.version === edit.version));
  const lastStore = earlier.findLastIndex(p => p.channel === "store");
  const storeNotes = channel === "store" ? since(earlier.slice(lastStore + 1)) : undefined;
  return { delta, versionNotes, storeNotes };
}

/** Called under the same writer lock as each input. Nothing is consumed on preview or a failed observation. */
export async function refreshNotes(store: Pick<Store, "verifiedEditions" | "notePublications" | "publishNotes">, app: AppleObserver, observation: Observation | null) {
  if (!observation) return;
  const editions = await store.verifiedEditions(app.scope);
  if (!editions.length) return;
  const publications = await store.notePublications(app.scope);
  const history = Map.groupBy(observation.history, item => item.version + "/" + item.number);
  const published = new Set(publications.map(p => p.snapshotId + "/" + p.channel));
  for (const { edit, archive } of editions.sort((a, b) => compareBuilds(a.edit, b.edit))) {
    const { snapshot, receipt } = archive;
    const { version, number, snapshotId, revision } = edit;
    if (snapshot.id !== snapshotId || receipt?.snapshotId !== snapshotId || snapshot.bundleId !== app.bundleId ||
        snapshot.appId !== app.appId || snapshot.platform !== app.platform || !sameRepository(snapshot.repository, app.repository)) continue;
    const matches = history.get(version + "/" + number) ?? [];
    const item = matches[0];
    if (matches.length !== 1 || !item?.valid || (item.mapping && item.mapping.sha !== snapshot.sha)) continue;
    for (const [channel, time] of [["internal", item.internalAt], ["beta", item.publicAt], ["store", item.storeAt]] as const) {
      if (time === undefined || published.has(snapshotId + "/" + channel)) continue;
      const notes = notesFor(edit, channel, publications);
      if (!notes) continue;
      const publication = { version, number, snapshotId, revision, appleBuildId: item.id, channel, releasedAt: new Date(time).toISOString(), ...notes };
      await store.publishNotes(app, publication);
      publications.push(publication);
    }
  }
}
