# Yogurt team server

A small server a team runs for itself, so the people in a meeting can share what Yogurt made of it:

- **Shared meetings.** A meeting someone shares goes to everyone else's Yogurt with its notes, summary and transcript, filed in the same folders (nested as they are) or left unfiled.
- **Live meetings.** While a shared meeting records, its transcript, the owner's notes and, once written, the summary are sent as they change. Teammates follow along read-only in Yogurt (**Go to → Live from your team**), in a terminal (`src/cli.ts`), or on the server's web page. Anyone with the meeting's link can read along, with or without Yogurt.

One Node process, one SQLite file, no dependencies. Yogurt talks to no other server for any of this.

## What it does not do

**It does not encrypt by itself.** Meetings are stored on the server as plain text. On its own it speaks plain HTTP: run it inside your own VPN (WireGuard, Tailscale, Nebula and the like) and put HTTPS in front with a reverse proxy (below). Do not put it on an address the internet can reach.

## HTTPS with Caddy

Keep the server on `127.0.0.1` and let Caddy face the VPN. Caddy then decides who reaches the server, so bind it to the VPN address only.

With Tailscale, which can issue a real certificate for the machine's tailnet name (`tailscale cert` must be allowed in the admin console):

```caddyfile
{
	default_bind 100.64.0.1        # this machine's Tailscale address
}
team-box.your-tailnet.ts.net {
	reverse_proxy 127.0.0.1:3200 {
		flush_interval -1          # live transcripts are a stream: pass every line on at once
	}
}
```

On any other VPN, Caddy can be its own certificate authority:

```caddyfile
https://10.8.0.1 {
	bind 10.8.0.1
	tls internal
	reverse_proxy 127.0.0.1:3200 {
		flush_interval -1
	}
}
```

With `tls internal`, every member's computer has to trust Caddy's root certificate once: copy `/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt` to it and add it to the system's trusted certificates (on Fedora: `sudo cp root.crt /etc/pki/ca-trust/source/anchors/yogurt-team.crt && sudo update-ca-trust`). Yogurt uses the system's trusted certificates. Then use the `https://` address in Yogurt's Settings.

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

## Members and access keys

Each person gets an access key: 32 random bytes, shown once. The server keeps only its SHA-256, so a copy of the database holds no usable key. Yogurt sends it as `Authorization: Bearer …` and keeps it sealed in the system keychain. Removing a member stops their key at once; to replace a lost or leaked key, remove the member and add them again. Keys don't expire.

A live link is not an access key: it opens that one meeting's live stream and nothing else, and stops working an hour after the meeting's last change.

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
- **Live meetings** need "Show the transcript live" on, on the recording person's Yogurt. Their transcript, notes and summary go out as they change; the summary, written after the recording stops, follows to the same place. A live meeting is kept in the server's memory only, until an hour after its last change.
  - **In Yogurt:** **Go to → Live from your team** (or Settings → Team → Open live transcripts) lists what is live; open one to follow its transcript, notes and summary, read-only. **Save a local copy** there keeps what is shown at that moment as a meeting of your own.
  - **In a terminal:** `TEAM_KEY=<key> node src/cli.ts https://team-box…` lists what is live; add a meeting id to follow it. A live link works without a key: `node src/cli.ts 'https://team-box…/live/<id>#k=…'`. `--notes` and `--summary` print those as they change (with `--summary` it waits for the summary after the recording ends).
  - **In a browser:** the link in the meeting's Share menu ("Copy live transcript link") carries its own key, so anyone on the VPN with the link can read that one meeting. `/live` lists what is live for members.
- **Local copies.** A teammate's shared meeting has **Save a local copy** in its Share menu. The copy is a meeting of your own, in the same folders (or unfiled), and keeps what the meeting held at that moment: it is not changed when the owner changes theirs or takes it back, and it is never shared.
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
| `POST /v1/live/<id>` | `{ title, viewKey, lines?, partial?, ended?, notes?, summary? }`. A line sent again under its `key` replaces itself; notes and summary are whole texts. |
| `GET /v1/live` | What is live. |
| `GET /v1/live/<id>/events` | Server-sent events: `snapshot`, then `lines`, `partial`, `notes`, `title`, `ended`, `resumed`. Opens with a member's key, or with the link's key in `X-View-Key`. |
| `GET /live`, `GET /live/<id>` | The watch page. |
| `GET /healthz` | |

Tests are with the app's: `app/test/teamServer.test.ts`, `app/test/team.test.ts` (several Yogurts against a real server) and `app/e2e/team.spec.ts`.
