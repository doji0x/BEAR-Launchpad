import { requireValue,uuid } from '../../../base44/shared/solRewards/primitives.js';

// Private orchestration only. Role-separated services retain their own policy,
// custody and broadcast gates. A cycle UUID is never reused for new economics.
export function createWorkerExecutors({reservations,builder,signer,delivery}) {
  requireValue([reservations?.reserve,builder?.prepare,signer?.signApproved,delivery?.dispatch].every(f=>typeof f==='function'),'WORKER_SERVICES_REQUIRED');
  const execute=purpose=>async({cycleId,sourceMint,principalLamports,feeCeilingLamports,rentCeilingLamports,correlationId=crypto.randomUUID()})=>{
    uuid(cycleId);uuid(correlationId);
    const reserved=await reservations.reserve({reservationId:cycleId,sourceMint,purpose,principalLamports:purpose==='collection'?'0':principalLamports,feeCeilingLamports,rentCeilingLamports},{correlationId});
    if(reserved.status==='settled')return {cycleId,status:'settled'};
    requireValue(['reserved','frozen'].includes(reserved.status),'WORKER_CYCLE_UNAVAILABLE');
    await builder.prepare({attemptId:cycleId,reservationId:cycleId,correlationId});
    const signed=await signer.signApproved({attemptId:cycleId,correlationId});
    return {...await delivery.dispatch({attemptId:cycleId,correlationId}),cycleId,signature:signed.signature};
  };
  return {collect:execute('collection'),buyAndBurnOfficial:execute('official'),buyAndBurnSource:execute('child')};
}
