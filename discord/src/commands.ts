// The app's slash commands, registered globally by /admin/setup (`PUT /applications/<id>/commands`).
// https://discord.com/developers/docs/interactions/application-commands

import { PREBUILT } from "./catalog";

/** Manage Server: who may use /agent until a server's admins change it under Integrations. */
const MANAGE_GUILD = "32";

const nameOption = (description: string) => ({ type: 3, name: "name", description, required: true, autocomplete: true, max_length: 32 });

export const COMMANDS = [
  {
    name: "agent",
    description: "Spawn and manage nest agents in this server",
    type: 1,
    // Guild only.
    contexts: [0],
    default_member_permissions: MANAGE_GUILD,
    options: [
      {
        type: 1,
        name: "spawn",
        description: "Spawn a new agent: it gets a role to ping and posts as itself",
        options: [
          {
            type: 3,
            name: "template",
            description: "What kind of agent",
            required: true,
            choices: Object.entries(PREBUILT).map(([value, p]) => ({ name: `${p.title}: ${p.description}`.slice(0, 100), value })),
          },
          { type: 3, name: "name", description: "Its name (and its role's)", required: true, min_length: 2, max_length: 32 },
          { type: 3, name: "instructions", description: "Anything it should know or do", required: false, max_length: 1500 },
          { type: 3, name: "avatar", description: "An https image URL for its avatar (default: one drawn from its name)", required: false, max_length: 512 },
        ],
      },
      { type: 1, name: "list", description: "This server's agents" },
      { type: 1, name: "end", description: "End an agent for good", options: [nameOption("The agent to end")] },
      { type: 1, name: "interrupt", description: "Stop what an agent is doing right now", options: [nameOption("The agent to interrupt")] },
    ],
  },
];
