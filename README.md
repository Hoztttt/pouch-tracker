# Pouch Tracker

Count your nicotine pouches and see how long it has been since the last one. Free, private, and works offline. Every feature is included, with no account and no ads.

<p>
  <img src="docs/today.png" width="240" alt="Today screen: a 24-hour dial with the time since the last pouch, and today's count">
  <img src="docs/history.png" width="240" alt="History screen: a month calendar shaded by pouches per day">
  <img src="docs/stats.png" width="240" alt="Stats screen: pouches per day, averages, and money saved">
</p>

*The numbers in these pictures are made up.*

## What it does

- **Log in one tap**, or add brand, strength, time, trigger and a note. Undo, edit or delete anything.
- **Live timer** since your last pouch, on a dial that shows when you had each one today.
- **Urge timer**: five minutes with a breathing guide. Log the urges you beat.
- **Cut down** with a daily limit that can lower itself on a schedule.
- **History and stats**: calendar, daily and weekly charts, time of day, usual gap, money spent and saved.
- **Save to GitHub** (optional): every log is encrypted with your password and copied to a repo of yours, so a lost phone does not lose your history.
- **Backup**: save everything to a file and restore it on any device.

## Put it on your phone

Open the app's web address, then:

- **iPhone**: in Safari, tap Share, then Add to Home Screen. Do this before you start logging, because Safari and the Home Screen app can keep separate logs.
- **Android**: in Chrome, open the menu, then tap Add to Home screen.

## Your data

Logs are saved in your browser on your device. The page can only contact its own site and GitHub, and it contacts GitHub only if you connect a repo. Without that, clearing your browser data or losing the device loses the logs, so either connect a repo or save a backup now and then.

### Save to GitHub

1. [Make an access key](https://github.com/settings/personal-access-tokens/new?name=Pouch+Tracker&description=Lets+Pouch+Tracker+save+your+logs&contents=write&expires_in=none). Under Repository access, choose **Only select repositories** and pick your copy of this repo, or any other repo of yours. The link fills in the rest.
2. In the app, open Settings and find Save to GitHub. Paste the key, choose a password, and tap Connect.

Logging works offline and catches up later, and several devices can share one repo. On a new phone, connect the same repo with the same password and everything comes back.

**What others can see.** Logs are encrypted on your device (AES-256, with a key made from your password) and saved as one file on the `logs` branch. In a public repo anyone can download that file, but not read it without the password. They can:

- **Try to guess the password**, for as long as they like. Use several random words, never a name or a date. Old versions of the file stay in the repo's history, so changing the password later does not protect them.
- **See when each save happened**, which is about when you logged something. A private repo hides this too.

**If you forget the password,** nobody can reset it. As long as one device still has your logs, delete the `logs` branch on GitHub and connect again with a new password.

**The access key** can change anything in the repo you picked. It is stored in your browser on that device, and any other page you host at the same `github.io` address could read it, so only host pages you trust there. If a device is lost, [delete its key](https://github.com/settings/personal-access-tokens).

## Run it on a computer

You need Python 3 to serve it and Node 22 or newer for the tests. There is nothing to install or build.

```sh
npm start   # then open http://localhost:4173
npm test
```

| File | What is in it |
| --- | --- |
| `js/stats.js` | All the calculations |
| `js/store.js` | Saving on the device, backups, and merging two copies |
| `js/sync.js` | Saving to a GitHub repo |
| `js/lock.js` | Encrypting logs with your password |
| `js/app.js` | The screens |
| `sw.js` | Offline support. Add any new file to the list at the top. |

## Host your own copy

Fork this repository, then go to Settings, Pages, choose **Deploy from a branch**, and pick `main` and `/ (root)`.
