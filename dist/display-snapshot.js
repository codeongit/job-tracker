// The workspace reader supplies validated, acyclic records. Only these two
// roots are used as keys for display and backup calculations.
const snapshots = new WeakSet();

function deepFreeze(value) {
  if (!value || typeof value !== 'object') return;
  Object.freeze(value);
  for (const field of Object.values(value)) deepFreeze(field);
}

export function freezeWorkspaceForDisplay(workspace) {
  deepFreeze(workspace);
  snapshots.add(workspace);
  snapshots.add(workspace.data);
  return workspace;
}

export const isDisplaySnapshot = (value) => snapshots.has(value);
