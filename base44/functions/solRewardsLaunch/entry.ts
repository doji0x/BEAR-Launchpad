import { createClientFromRequest } from 'npm:@base44/sdk@0.8.65';
import { secrets } from 'base44:runtime';
import { createLaunchBridge } from '../../shared/solRewards/launchBridge.js';

export default createLaunchBridge({
  createClient: createClientFromRequest,
  readSecret: (name: string) => secrets.get(name),
  log: (event: unknown) => console.info(JSON.stringify(event)),
});
