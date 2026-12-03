import { retiredLaunchResponse } from '../../shared/solRewards/launchGate.js';

// Do not forward to an older hosted launch endpoint that could bypass the lock.
export default async function() {
  return retiredLaunchResponse();
}
