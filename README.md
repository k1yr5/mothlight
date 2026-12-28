# mothlight

**Hold a light up to your server.** A single-file, zero-dependency window into live logs,
listening ports and connections, CPU / memory / disks / network, processes and SQLite databases —
read-only, localhost by default, no accounts, no cloud.

> v0.1.0 is being built in the open. The engineering contract lives in [`docs/SPEC.md`](docs/SPEC.md).
> Until the first release tag, expect rough edges.

## Try it

```bash
git clone https://github.com/k1yr5/mothlight.git
cd mothlight
node mothlight.js --demo
# open http://127.0.0.1:4280
```

On a real server, copy the single file and point it at what you want to watch:

```bash
scp mothlight.js you@server:/tmp/ && ssh you@server 'node /tmp/mothlight.js --logs /var/log/nginx/error.log --db /srv/app/data/shop.sqlite'
```

Requires Node.js 22.5 or newer. Nothing to install.

## License

MIT
