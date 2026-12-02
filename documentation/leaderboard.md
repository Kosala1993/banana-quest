# Jungle Champions Leaderboard

## Purpose

The Jungle Champions leaderboard compares registered Banana Quest players by their best completed Level 1 attempt. It is read-only and accessible from the welcome, gameplay, and results screens.

## Ranking rules

- Only authenticated registered players participate.
- Only `game_results` rows with `result = 'completed'` qualify.
- Each player appears once, using the highest `final_score` for that player.
- Equal scores are ordered by earlier `completed_at`.
- Equal score and completion time are ordered by ascending user ID.
- Rank is deterministic and is calculated by SQLite on every request.
- Active attempts and `game_over` results are excluded.
- The default view shows 10 entries; the UI and API also support 50.
- The authenticated user's rank is returned even when they are outside the displayed top list.

## Database integration

The feature reuses `users`, `game_attempts`, and `game_results`. No migration or duplicate score table is required. A CTE selects one best completed row per user, then ranks rows by score, completion time, and user ID.

An attempt becomes eligible automatically when the existing answer endpoint sets an attempt to `completed` and inserts its `game_results` row. Starting, restarting, or losing an attempt does not modify leaderboard data.

## API

`GET /api/leaderboard?limit=10`

- Requires the existing session middleware.
- Supports only limits `10` and `50`.
- Returns public usernames and result fields only.
- Returns `{ leaderboard, currentPlayer }`.
- Invalid limits return `400`; unauthenticated requests return `401`.
- POST and browser score submission routes are not provided.

## Frontend

The separate `public/js/leaderboard.js` module opens a modal on leaderboard button clicks, fetches rankings, and renders loading, empty, error, Top 10, and Top 50 states. Usernames are inserted with `textContent`; no ranking value is sent by the browser. The current player receives a highlight and separate rank card.

## Security and virtual identity

The backend reads the player ID from `request.session.user.id` and never trusts a player ID or score from the browser. Email addresses, password hashes, session identifiers, and CSRF tokens are not returned. No endpoint writes or deletes leaderboard rows.

## Event-driven behavior

Leaderboard events are button-driven: open, Top 10, Top 50, refresh, close, and back. It does not poll automatically and does not alter active attempts.

## Testing

The existing Node test runner and Supertest suite cover registration/authentication, real game completion, empty and populated rankings, exclusions, score sorting, ties, duplicate attempts, limits, unauthorized access, and current-player position. Run:

```powershell
npm.cmd test
```

## Limitations

Completion timestamps use SQLite text values and ranking therefore depends on the existing timestamp format. Concurrent writes use the application's SQLite transaction patterns. Pagination beyond 50 is not exposed. The feature can be expanded later to per-level or seasonal leaderboards if the database and attempt model include additional level identifiers.
