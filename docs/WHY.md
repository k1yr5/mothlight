# Why mothlight

It is 2:14 in the morning and something is wrong with the server. A page went out, or a customer wrote in, or a cron job quietly stopped finishing. You ssh in. You type `df -h`. Then `free -m`. Then `tail -n 50 /var/log/nginx/error.log`. Then `ss -tulpn`, `ps aux --sort=-%cpu | head`, and maybe `ls -lh /srv/app/data/` because someone once told you that a large `-wal` file means something.

Every one of those tools is good. They are already on the machine, they are fast, and they have answered these questions for decades. The problem is not the tools. It is that the answer is scattered across six commands and your own memory, and at 2 a.m. your memory is the least reliable part of the system.

There are two usual responses to this. One is to memorise harder. The other is to install a monitoring stack: a collector on every host, a time-series database to hold its samples, a dashboard server, a query language, a user account, and a retention policy to decide how long to keep it all. By the time the dashboard loads, it is 2:40 and you are reading a graph of six hours to find out what happened in the last six minutes. Somewhere along the way, watching a server started to weigh more than the server.

mothlight is a third answer: a small one.

## One file, one page

mothlight is a single JavaScript file. You copy it to the host with `scp`, run `node mothlight.js`, and open a page. That is the entire installation. There is no package to fetch, no dependency tree to audit, no daemon that stays behind, no config directory to clean up later. It runs on the Node.js you already have, and when you want it gone you delete the file.

The page is one page. It opens on what the machine is doing right now: processor, memory, disks, traffic, and a short list of observations at the top that say things like "the disk holding /var is 87% full" or "something is listening on port 5432 and it is reachable from outside this machine". Below that, tabs for the logs, the network, the processes and the SQLite databases you pointed it at. Nothing is hidden behind a query language. Nothing needs a manual.

We think that is the right size for the question most of us actually have: *is anything wrong right now, and if so, where do I look?* That is not the same question a long-term metrics platform answers, and we are not pretending it is.

## Light, not weight

A few convictions shaped every choice here.

**Looking should be free.** Checking on a server should not cost an install, a sign-up or a maintenance obligation. If reaching for mothlight takes longer than typing `df -h`, you won't reach for it. So it has to start in a moment, from one file, with nothing to set up.

**Read-only, and proud of it.** mothlight reads. It does not write to your logs or your databases, does not touch configuration, does not restart anything, and does not send a single request out to the internet. The SQLite files are opened read-only. A viewer that can change things is a viewer you have to think twice about before running on a production host. We would rather you never have to think twice.

**Quiet by default.** It listens on `127.0.0.1`. To show the page to another machine you either open an SSH tunnel, which you probably already use, or you say so explicitly by binding to another address — and that requires a token. There are no accounts because there is nobody to make an account with. No telemetry leaves the host because nothing leaves the host.

**Plain answers, with the numbers behind them.** Every observation tells you what it noticed in one or two sentences a person can read without a glossary, and lists the evidence it used: the mount point, the address and port, the process and its PID. If you disagree, the snapshot API gives you the same raw numbers the page uses. Observations come from fixed thresholds written in plain code. The same snapshot always produces the same list, which means you can learn exactly why something was said, and when you have fixed the cause, watch it go away.

**Memory, not history.** The sparklines on the Pulse view are drawn from a small ring of recent samples kept in memory — 150 of them by default, a few minutes of the machine's life. When you stop mothlight, they are gone. That is a feature. We are not building a place for your data to accumulate. Your logs stay where they are; your metrics die with the process. If you need history, there are excellent tools built for it, and we are glad they exist.

**Honest about blind spots.** Some numbers are not available on some systems. Load average on Windows is a dash, not a zero. Temperatures only appear where the kernel exposes them. A database that cannot be opened read-only is reported as unavailable, with the reason, instead of being quietly skipped. When nothing is wrong and mothlight has something to show, it says so in one line. When it has no log files to follow, it tells you how to point it at some. A small tool earns trust by being candid about what it cannot see.

## What it is not

mothlight is not an application performance monitor. It does not trace requests, sample stacks or draw service maps. It is not an alerting system: it will never page you, and if you close the tab it stops watching. It keeps no long-term storage, so it cannot tell you what last Tuesday looked like. It is not a security scanner; it tells you a port is open to the world and leaves the judgement to you. And it does not try to be clever. Its observations are thresholds, not predictions.

There are tools for all of those jobs, and many of them are very good. We wanted to make the small thing well: the lamp you hold up when you need to see what is in front of you.

## Who it is for

For the person who runs one server for a small business and does not want a second job tending a monitoring stack. For the developer who deploys to a VPS on Friday and wants to see, on Sunday, that the disk is filling. For the team that already has serious observability for its fleet, and would like something they can copy onto a strange machine in thirty seconds to see what is going on before they commit to anything heavier.

If that sounds like a tool you would like to exist, it already does. It is one file. Hold it up to your server.
