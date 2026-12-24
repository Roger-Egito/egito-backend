/**
 * The connector that gives Claude my career context, and the CV or the game's page someone asked
 * it to edit from the panel. An MCP server at /functions/v1/career.
 * Someone adds it once to their Claude account and signs in through the admin panel. After that
 * every call runs as that person, so the database decides what they see and change (the context
 * migration and the Claude one). The project's secret key only reads the words to avoid (store.ts).
 *
 * The gateway's own token check is off for it (config.toml), because Claude's first request has
 * no token yet and needs the answer that says where to sign in. Every request after that has its
 * token checked here.
 */
import { createMcpHandler } from '@modelcontextprotocol/server';
import { pipeline } from '@supabase/middleware';
import { withOAuthProtectedResource, withSupabase } from '@supabase/server';
import { careerServer } from './server.ts';
import { databaseStore } from './store.ts';

Deno.serve(
  pipeline([withOAuthProtectedResource(), withSupabase({ auth: 'user' })], (request, { supabase, supabaseAdmin }) =>
    createMcpHandler(() => careerServer(databaseStore(supabase, supabaseAdmin))).fetch(request),
  ),
);
