/** Only installed for Deno, whose own check (`npm run typecheck`) knows its real types. */
declare module '@supabase/supabase-js' {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export type SupabaseClient = any;
}
