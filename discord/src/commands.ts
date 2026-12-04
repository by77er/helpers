// The app's slash commands, registered globally by /admin/setup (`PUT /applications/<id>/commands`).
// https://discord.com/developers/docs/interactions/application-commands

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
          // Autocompleted from the prebuilt templates and the server's own (Discord's fixed choices stop at 25).
          { type: 3, name: "template", description: "What kind of agent", required: true, autocomplete: true, max_length: 100 },
          { type: 3, name: "name", description: "Its name (and its role's)", required: true, min_length: 2, max_length: 32 },
          { type: 3, name: "instructions", description: "Anything it should know or do", required: false, max_length: 1500 },
          { type: 3, name: "avatar", description: "An https image URL for its avatar (default: one drawn from its name)", required: false, max_length: 512 },
        ],
      },
      { type: 1, name: "list", description: "This server's agents" },
      { type: 1, name: "end", description: "End an agent for good", options: [nameOption("The agent to end")] },
      { type: 1, name: "interrupt", description: "Stop what an agent is doing right now", options: [nameOption("The agent to interrupt")] },
      {
        type: 1,
        name: "home",
        description: "Give an agent a home channel, where it answers every message without a ping (no channel: take it away)",
        options: [
          nameOption("The agent"),
          // Text and announcement channels only.
          { type: 7, name: "channel", description: "Its home channel (leave out to take its home away)", required: false, channel_types: [0, 5] },
        ],
      },
    ],
  },
];
