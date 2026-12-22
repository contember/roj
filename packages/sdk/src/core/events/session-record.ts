/**
 * What the host keeps about a session inside the session directory. A session is rebuilt from it, its preset and
 * workspace included, so nothing that runs for the agent may write there.
 */

/** Directory of the file event store. */
export const EVENTS_DIR = '.events'

/** The session's own log file. */
export const SESSION_LOG_FILE = 'session.log'
