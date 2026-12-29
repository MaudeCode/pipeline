// Fields installed in the checked pages by the Playwright scripts and the native rail fixture.
type RailPosition = import("../public/lib/duo.js").Position;
type RailState = {
  tab: string;
  context: string;
  modal: boolean;
  back: boolean;
  backLabel?: string | null;
  tabs: { path: string; badge: number }[];
  actions: { path: string; badge: number; url?: string; accessibilityValue?: string }[];
  filters: {
    id: string;
    fields: { key: string; value: string; options: { value: string }[] | null }[];
  } | null;
};

interface Window {
  pendingReads: number;
  readConcurrency: Record<string, { active: number; max: number }>;
  listReads: number;
  releaseWrites: number;
  refreshing: boolean;
  railOpened?: string;
  railPosition: RailPosition;
  railPositionCount?: number;
  railState: RailState;
  oldRail: RailState;
  schedulerRail(action: string, path: string, context: string, value?: string, revision?: number): void;
  schedulerDuo: {
    version: number;
    publish(state: RailState): void;
    pull?(): Promise<void>;
    activate?(generation: number, position: RailPosition): void;
  };
}
