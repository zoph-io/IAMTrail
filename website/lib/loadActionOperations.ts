import fs from "fs";
import path from "path";

export type ConditionContext = Record<string, string[]>;

export type ActionOperation = {
  operation: string;
  /** The Service Reference file that lists the operation. */
  service: string;
  /** Condition under which the operation needs this action, if AWS gives one. */
  context: ConditionContext | null;
  sdk: { package: string; client: string; method: string }[];
  alsoRequires: { action: string; context: ConditionContext | null }[];
};

export type ActionOperationsEntry = {
  total: number;
  operations: ActionOperation[];
};

type ActionOperationsFile = {
  schemaVersion: number;
  source: string;
  sourceUrl: string;
  sourceDocs: string;
  generatedAt: string;
  available: boolean;
  operations: Record<string, ActionOperationsEntry>;
};

let cached: ActionOperationsFile | null | undefined;

function readOperations(): ActionOperationsFile | null {
  if (cached !== undefined) return cached;
  const dataPath = path.join(process.cwd(), "public/data/action-operations.json");
  try {
    cached = JSON.parse(fs.readFileSync(dataPath, "utf8")) as ActionOperationsFile;
  } catch {
    cached = null;
  }
  return cached;
}

/**
 * The API operations that need an action. Undefined when the mapping could not
 * be built (say nothing), null when AWS maps no operation to it.
 */
export function getActionOperations(
  action: string,
): ActionOperationsEntry | null | undefined {
  const file = readOperations();
  if (!file?.available) return undefined;
  return file.operations[action.toLowerCase()] ?? null;
}

export function getActionOperationsMeta(): { sourceDocs: string } | null {
  const file = readOperations();
  return file?.available ? { sourceDocs: file.sourceDocs } : null;
}
