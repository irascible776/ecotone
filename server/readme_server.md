# server

The Node service. Start at `main.ts` for the HTTP routes and startup. It connects the game, scheduler, storage, and live updates.

`main.ts` starts the accounts service and the runtime directory. Each world runs even when its viewing room is empty.
