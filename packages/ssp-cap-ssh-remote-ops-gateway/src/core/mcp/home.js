import { join } from 'node:path';
export function mcpHome() {
  const override = process.env.SSP_DATA_DIR;
  if (!override) throw new Error('SSP_DATA_DIR (--data) is required');
  return join(override, 'ssh-state');
}
export const mcpStatePath = () => join(mcpHome(), 'state.json');
export const mcpRunDir = () => join(mcpHome(), 'run');
