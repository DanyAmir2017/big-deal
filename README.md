# Big Deal — live money board

A shared money tracker for your card table. One person opens a table, shares the link, and everyone joins from their own phone. Every balance is visible to everyone, live.

## Rules it handles
- Everyone starts with **250,000**.
- **New deal**: pick the dealer and their money is doubled (×2). Starting a new deal saves the previous round's balances.
- **Pay**: send money to another player while you negotiate.
- **Showdown**: two players can't agree, so they show cards. Winner ×2, loser ÷4.
- **Rounds** tab: balances saved after every round.
- The host can undo, correct a balance, remove a player, or start a new game.
- The deck hint shows which cards to use for the number of players (3 → A K Q, 4 → A K Q J, …).

## Run it locally
```
node server.js
```
Then open http://localhost:3000. It needs Node 18 or newer and has no dependencies.

## Put it online (free): Render
1. Push this folder to a GitHub repo.
2. On render.com, choose New → Web Service and pick the repo.
3. Set the build command to `npm install` and the start command to `npm start`.
4. Deploy, then open the `.onrender.com` URL and tap **Open table**.

Railway and Fly.io also work. Vercel and Netlify **won't** work, because the app needs a server that stays running to push live updates.

Rooms are kept in memory and in `rooms.json`. On Render's free tier the server sleeps after about 15 minutes with nobody connected, and a restart clears the rooms. That's fine for a game night. If you need rooms to last longer, use a paid instance or attach a disk.
