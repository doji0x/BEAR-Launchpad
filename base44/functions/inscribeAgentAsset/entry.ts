import { retiredLaunchResponse } from '../../shared/solRewards/launchGate.js';

// This legacy entrypoint could create a Pump coin outside the mandatory lock.
export default async function() {
  return retiredLaunchResponse();
}
