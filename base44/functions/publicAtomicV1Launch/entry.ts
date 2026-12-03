export default async function(req: Request): Promise<Response> {
  return Response.json({ error: 'New launches are paused until the mandatory SOL rewards policy is ready.', enabled: false }, { status: 410 });
}
