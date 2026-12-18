import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { base44 } from '@/api/base44Client';
import { rewardError } from '@/lib/hostedRewards';

export default function useHostedRewards() {
  const client = useQueryClient();
  const invoke = async body => {
    try {
      const response = await base44.functions.invoke('solRewardsWorker', body);
      if (response.data?.error) throw new Error(response.data.error);
      return response.data;
    } catch (error) { throw new Error(rewardError(error)); }
  };
  const refresh = () => client.invalidateQueries({ queryKey: ['hosted-sol-rewards'] });
  const control = useMutation({ mutationFn: invoke, onSettled: refresh, retry: false });
  const run = useMutation({ mutationFn: () => invoke({ action: 'run' }), onSettled: refresh, retry: false });
  const query = useQuery({ queryKey: ['hosted-sol-rewards'], queryFn: () => invoke({ action: 'status' }), retry: false,
    refetchInterval: q => run.isPending || q.state.data?.pending || q.state.data?.locked ? 5000 : 30000, refetchOnWindowFocus: true });
  return { query, control, run, refresh };
}
