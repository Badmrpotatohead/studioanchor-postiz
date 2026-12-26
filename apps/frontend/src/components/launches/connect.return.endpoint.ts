// connect-return-v1: where the account picker saves the ticked accounts.
// A connect started from StudioAnchor Marketing belongs to the workspace that
// started it. The public route finds that workspace from the sign-in's state.
// The signed-in route uses whichever workspace this browser has open here, so
// an unrelated session would make the save fail with "Integration not found".
export function pickerSaveEndpoint(input: {
  integrationId: string;
  logged: boolean;
  startedElsewhere: boolean;
}): string {
  return input.logged && !input.startedElsewhere
    ? `/integrations/provider/${input.integrationId}/connect`
    : `/integrations/public/provider/${input.integrationId}/connect`;
}
