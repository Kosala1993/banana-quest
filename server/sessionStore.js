import session from 'express-session';

export class SQLiteSessionStore extends session.Store {
  constructor(db) {
    super();
    this.db = db;
    this.getStatement = db.prepare('SELECT sess FROM quest_sessions WHERE sid = ? AND expires > ?');
    this.setStatement = db.prepare(`INSERT INTO quest_sessions(sid, sess, expires, user_id) VALUES(?, ?, ?, ?)
      ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expires = excluded.expires, user_id = excluded.user_id`);
    this.deleteStatement = db.prepare('DELETE FROM quest_sessions WHERE sid = ?');
    this.deleteUserStatement = db.prepare('DELETE FROM quest_sessions WHERE user_id = ? AND sid != ?');
  }

  get(sid, callback) {
    try {
      const row = this.getStatement.get(sid, Date.now());
      callback(null, row ? JSON.parse(row.sess) : null);
    } catch (error) { callback(error); }
  }

  set(sid, value, callback = () => {}) {
    try {
      const expires = value.cookie?.expires ? new Date(value.cookie.expires).getTime() : Date.now() + 86400000;
      const userId = value.user?.id ?? value.pendingAuth?.userId ?? null;
      this.setStatement.run(sid, JSON.stringify(value), expires, userId);
      callback(null);
    } catch (error) { callback(error); }
  }

  touch(sid, value, callback = () => {}) { this.set(sid, value, callback); }
  destroyUserSessions(userId, exceptSid = '', callback = () => {}) {
    try { this.deleteUserStatement.run(userId, exceptSid); callback(null); }
    catch (error) { callback(error); }
  }
  destroy(sid, callback = () => {}) {
    try { this.deleteStatement.run(sid); callback(null); }
    catch (error) { callback(error); }
  }
}