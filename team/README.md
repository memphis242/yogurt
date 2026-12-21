# Yogurt team server

A small server a team runs for itself, so the people in a meeting can share what Yogurt made of it:

- **Shared meetings.** A meeting someone shares goes to everyone else's Yogurt with its notes, summary and transcript, filed in the same folders (nested as they are) or left unfiled.
- **Live transcripts.** While a shared meeting records, its transcript appears on a web page as it is written. Anyone with the meeting's link can read along, with or without Yogurt.

One Node process, one SQLite file, no dependencies. Yogurt talks to no other server for any of this.

## What it does not do

**It does not encrypt.** Meetings are stored on the server as plain text and sent over plain HTTP. It is meant for a machine you run, reachable only inside your own VPN (WireGuard, Tailscale, Nebula and the like), where the VPN does the encrypting and decides who can connect. Do not put it on an address the internet can reach. If you want HTTPS as well, put a reverse proxy in front; Yogurt accepts `https://` addresses.

## Run it

Needs Node 24.

```sh
cd team
TEAM_HOST=100.64.0.1 node src/main.ts       # this machine's address inside the VPN
```

| Setting | Default | |
|---|---|---|
| `TEAM_HOST` | `127.0.0.1` | The address to listen on. Set it to the machine's VPN address. Never `0.0.0.0` on a machine with a public address. |
| `TEAM_PORT` | `3200` | |
| `TEAM_DATA` | `./data` | Folder for `team.db`. Made readable by this user only. |

As a service (`/etc/systemd/system/yogurt-team.service`):

```ini
[Unit]
Description=Yogurt team server
After=network-online.target
Wants=network-online.target

[Service]
User=yogurt
WorkingDirectory=/opt/yogurt/team
Environment=TEAM_HOST=100.64.0.1 TEAM_DATA=/var/lib/yogurt-team
ExecStart=/usr/bin/node src/main.ts
Restart=on-failure
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/var/lib/yogurt-team
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

If the VPN interface comes up after the service, listening on its address fails and systemd starts it again.

## Members

Each person gets an access key. It is shown once; the server keeps only its hash.

```sh
TEAM_DATA=/var/lib/yogurt-team node src/admin.ts add "Ada"
TEAM_DATA=/var/lib/yogurt-team node src/admin.ts list
TEAM_DATA=/var/lib/yogurt-team node src/admin.ts remove "Ada"   # the key stops working; what Ada shared stays
```

In Yogurt: **Settings → Connections → Team**, enter the server's address (`http://100.64.0.1:3200`) and the key. Yogurt keeps the key in the system keychain and refuses to connect on a computer without one.

## How sharing behaves

- **Nothing is shared unless asked.** A meeting is shared from its **Share** menu ("Share with team"), or all new meetings are when "Share new meetings with the team" is on. Meetings from before that switch was turned on stay private.
- **A meeting goes up when it is finished**: recorded, and its notes written. Later edits follow.
- **A meeting belongs to whoever shared it.** Everyone else has a copy. Changes made to a copy stay on that computer and are replaced the next time the owner changes the meeting.
- **Taking it back** ("Stop sharing with team", or moving it to the Trash) removes it from the server and moves everyone's copy to their Trash. Restoring it from the Trash does not share it again.
- **Folders** a shared meeting is filed in are shared with it, with the folders they sit inside. A shared folder is the whole team's: anyone renaming or moving it changes it for everyone, and the last change stands. Deleting a folder is never sent to others. Folders with no shared meeting in them stay private.
- **Live transcripts** need "Show the transcript live" on. The link is in the meeting's Share menu ("Copy live transcript link"); it carries its own key, so anyone on the VPN who has the link can read that one transcript. `http://<server>/live` lists what is live for members, who enter their access key. A live transcript is kept in memory only, and for one hour after the recording stops.
- **Disconnecting** a computer leaves what it shared on the server.

## Backups and moving

Everything is in `team.db` (with `team.db-wal` beside it while running). Stop the server and copy the folder. A server started on an empty database gets everything again from each Yogurt that connects with a key from the new database: each one notices the database changed and re-sends what it shares.

## Protocol

For anyone writing another client. All of `/v1` needs `Authorization: Bearer <access key>`; bodies are JSON. Types and validators are in `src/protocol.ts`.

| | |
|---|---|
| `GET /v1/me` | `{ name, members, epoch }` |
| `GET /v1/changes?since=<cursor>` | `{ changes, cursor, more, epoch }`: meetings and folders changed since the cursor, oldest first. A new `epoch` means a new database: start again from 0. |
| `PUT /v1/meetings/<id>` | Share or update a meeting. Only its owner may. |
| `DELETE /v1/meetings/<id>` | Take it back. Others get `{ deleted: true }`. |
| `PUT /v1/folders/<id>` | `{ name, parentId, icon, color }`. Any member; last write stands. |
| `POST /v1/live/<id>` | `{ title, viewKey, lines?, partial?, ended? }`. A line sent again under its `key` replaces itself. |
| `GET /v1/live` | What is live. |
| `GET /v1/live/<id>/events` | Server-sent events: `snapshot`, then `lines`, `partial`, `title`, `ended`, `resumed`. Opens with a member's key, or with the link's key in `X-View-Key`. |
| `GET /live`, `GET /live/<id>` | The watch page. |
| `GET /healthz` | |

Tests are with the app's: `app/test/teamServer.test.ts`, `app/test/team.test.ts` (several Yogurts against a real server) and `app/e2e/team.spec.ts`.
