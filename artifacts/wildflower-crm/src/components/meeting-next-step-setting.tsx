import { useQueryClient } from "@tanstack/react-query";
import { useGetMeetingNextStepSettings, useUpdateMeetingNextStepSettings, getGetMeetingNextStepSettingsQueryKey } from "@workspace/api-client-react";
import { InlineEditUserPicker, useUserNameMap } from "./user-picker";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui/card";
import { useToast } from "@/hooks/use-toast";

export function MeetingNextStepSetting() {
  const query = useGetMeetingNextStepSettings();
  const update = useUpdateMeetingNextStepSettings();
  const names = useUserNameMap();
  const cache = useQueryClient();
  const { toast } = useToast();
  return <Card><CardHeader><CardTitle>Meeting next steps</CardTitle>
    <CardDescription>Unknown owners are routed here and tagged Unassigned until confirmed or reassigned. Existing tasks are not reassigned when this setting changes.</CardDescription>
  </CardHeader><CardContent>
    {query.isLoading ? <p>Loading assignment setting…</p> : <InlineEditUserPicker
      label="Unassigned next steps go to" value={query.data?.assigneeUserId ?? null}
      display={names.get(query.data?.assigneeUserId ?? "") ?? "Choose a team member"}
      testIdBase="meeting-next-step-fallback-owner" onSave={async assigneeUserId => {
        try { await update.mutateAsync({ data: { assigneeUserId } }); await cache.invalidateQueries({ queryKey: getGetMeetingNextStepSettingsQueryKey() }); }
        catch (error) { toast({ title: "Choose an active team member", variant: "destructive" }); throw error; }
      }} />}
    {query.isError && <p className="text-sm text-destructive">No unambiguous active fallback owner is configured. Choose one before applying unassigned steps.</p>}
  </CardContent></Card>;
}
