let activeLimit = 10;

async function fetchLeaderboard(limit = activeLimit) {
  const status = document.querySelector('#leaderboard-status');
  const content = document.querySelector('#leaderboard-content');
  const refresh = document.querySelector('#refresh-leaderboard');
  status.textContent = 'Loading jungle rankings...';
  content.innerHTML = '';
  refresh.disabled = true;

  try {
    const response = await fetch(`/api/leaderboard?limit=${limit}`, { credentials: 'same-origin' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'The leaderboard could not be loaded.');
    status.textContent = data.leaderboard.length
      ? `Showing ${data.leaderboard.length} explorer${data.leaderboard.length === 1 ? '' : 's'}`
      : '';
    renderLeaderboard(data);
  } catch (error) {
    status.textContent = '';
    content.replaceChildren();
    const errorCard = document.createElement('p');
    errorCard.className = 'leaderboard-error';
    errorCard.textContent = error.message;
    content.append(errorCard);
  } finally {
    refresh.disabled = false;
  }
}

function renderLeaderboard(data) {
  const content = document.querySelector('#leaderboard-content');
  content.replaceChildren();

  if (!data.leaderboard.length) {
    const empty = document.createElement('p');
    empty.className = 'leaderboard-empty';
    empty.textContent = 'No Jungle Champions yet! Complete Level 1 to join the leaderboard.';
    content.append(empty);
  } else {
    const table = document.createElement('table');
    table.className = 'leaderboard-table';

    const head = document.createElement('thead');
    const headingRow = document.createElement('tr');
    ['Rank', 'Player', 'Best score', 'Completed'].forEach(label => {
      const heading = document.createElement('th');
      heading.textContent = label;
      headingRow.append(heading);
    });
    head.append(headingRow);
    table.append(head);

    const body = document.createElement('tbody');
    data.leaderboard.forEach(player => {
      const row = document.createElement('tr');
      row.className = `leaderboard-row rank-${player.rank}${player.isCurrentPlayer ? ' current-player' : ''}`;

      const rank = document.createElement('td');
      rank.className = 'rank-number';
      rank.textContent = `#${player.rank}`;

      const name = document.createElement('td');
      name.className = 'player-name-cell';
      name.textContent = player.username;
      if (player.rank === 1) {
        const champion = document.createElement('span');
        champion.className = 'champion-badge';
        champion.textContent = 'Jungle Champion';
        name.append(document.createTextNode(' '), champion);
      }
      if (player.isCurrentPlayer) {
        const you = document.createElement('span');
        you.className = 'you-badge';
        you.textContent = 'You';
        name.append(document.createTextNode(' '), you);
      }

      const score = document.createElement('td');
      score.className = 'score-cell';
      score.textContent = `${Number(player.score).toLocaleString()} pts`;

      const completed = document.createElement('td');
      completed.className = 'completion-date';
      const date = new Date(player.completedAt);
      completed.textContent = `${Number.isNaN(date.valueOf()) ? player.completedAt : date.toLocaleDateString()} · `;
      const badge = document.createElement('span');
      badge.className = 'completed-badge';
      badge.textContent = 'Level 1 complete';
      completed.append(badge);

      row.append(rank, name, score, completed);
      body.append(row);
    });
    table.append(body);
    content.append(table);
  }

  if (data.currentPlayer) {
    const current = document.createElement('div');
    current.className = 'current-player-card';
    current.textContent = `Your position: #${data.currentPlayer.rank} · ${data.currentPlayer.username} · ${Number(data.currentPlayer.score).toLocaleString()} pts`;
    content.append(current);
  }
}

async function openLeaderboard() {
  const dialog = document.querySelector('#leaderboard-dialog');
  if (!dialog.open) dialog.showModal();
  await fetchLeaderboard(activeLimit);
}

document.querySelectorAll('[data-leaderboard], #welcome-leaderboard-button').forEach(button => {
  button.addEventListener('click', openLeaderboard);
});
document.querySelectorAll('[data-limit]').forEach(button => {
  button.addEventListener('click', () => {
    activeLimit = Number(button.dataset.limit);
    document.querySelectorAll('[data-limit]').forEach(item => item.classList.toggle('active', item === button));
    fetchLeaderboard(activeLimit);
  });
});
document.querySelector('#refresh-leaderboard').addEventListener('click', () => fetchLeaderboard(activeLimit));
document.querySelector('#close-leaderboard').addEventListener('click', () => document.querySelector('#leaderboard-dialog').close());
document.querySelector('#leaderboard-back').addEventListener('click', () => document.querySelector('#leaderboard-dialog').close());
