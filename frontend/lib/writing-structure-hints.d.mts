export function writingStructureHints(input?: {
  text?: string | null;
  taskType?: string | null;
}): string[];

export function writingSelfCheckPrompts(taskType?: string | null): string[];
