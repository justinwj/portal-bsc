export const projectLabels = { invsys: 'invSys' } as const;
export type ProjectId = keyof typeof projectLabels;
export interface FileProject { version: 1; id: ProjectId }

export function isProjectId(value: unknown): value is ProjectId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(projectLabels, value);
}
