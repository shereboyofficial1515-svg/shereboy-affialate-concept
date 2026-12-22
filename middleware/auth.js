// middleware/auth.js
// Protects admin routes using a Supabase Auth session instead of our own
// hand-rolled JWT. The access token is sent either as an httpOnly cookie
// ("sb_token") or an Authorization: Bearer header, and is verified against
// Supabase itself (supabase.auth.getUser), not a locally-signed secret.
//
// A valid token only proves who someone is. Public sign-ups can be on in a
// Supabase project, so an account also needs a role:
//   owner   named in ADMIN_EMAILS / ADMIN_EMAIL, or app_metadata.role = "admin"
//           (which only the service role can set; users can't edit it themselves)
//   admin / editor   assigned by an owner in Admin Users (admin_roles table)
// With nothing configured, nobody has a role.

const { supabase, supabaseAdmin } = require('../config/supabase');
const asyncHandler = require('../utils/asyncHandler');

const EDITOR = ['products.edit', 'media.manage', 'ai.use', 'content.edit'];
const ADMIN = [...EDITOR, 'products.publish', 'content.publish', 'email.manage', 'settings.manage', 'ai.manage', 'audit.view', 'system.view'];
const OWNER = [...ADMIN, 'ai.keys', 'users.manage'];
const ROLE_PERMISSIONS = { owner: OWNER, admin: ADMIN, editor: EDITOR };

function isOwner(user) {
  if (!user) return false;
  if (user.app_metadata?.role === 'admin') return true;
  const allowed = `${process.env.ADMIN_EMAILS || ''},${process.env.ADMIN_EMAIL || ''}`
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  return !!user.email && allowed.includes(user.email.toLowerCase());
}

/** The account's role, or null if it has no access to the dashboard. */
async function roleFor(user) {
  if (!user) return null;
  if (isOwner(user)) return 'owner';
  if (!user.email) return null;
  const { data, error } = await supabaseAdmin.from('admin_roles').select('role').eq('email', user.email.toLowerCase()).maybeSingle();
  if (error) return null; // never grant access because a lookup failed
  return data && ROLE_PERMISSIONS[data.role] ? data.role : null;
}

function extractToken(req) {
  const bearer = req.headers.authorization?.startsWith('Bearer ')
    ? req.headers.authorization.split(' ')[1]
    : null;
  return req.cookies?.sb_token || bearer;
}

// Access tokens last an hour. Without renewing them, anyone working on a product for
// longer than that was signed out mid-edit and every upload and save failed.
const IDLE_LIMIT_MS = 12 * 60 * 60 * 1000; // signed out after this long without using the dashboard
const cookieOptions = () => ({ httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict' });

function setSessionCookies(res, session) {
  res.cookie('sb_token', session.access_token, { ...cookieOptions(), maxAge: (session.expires_in || 3600) * 1000 });
  if (session.refresh_token) res.cookie('sb_refresh', session.refresh_token, { ...cookieOptions(), maxAge: IDLE_LIMIT_MS });
}

function clearSessionCookies(res) {
  res.clearCookie('sb_token', cookieOptions());
  res.clearCookie('sb_refresh', cookieOptions());
}

// The dashboard sends several requests at once, but a refresh token works only once:
// requests carrying the same one share a single renewal.
const renewals = new Map();
function renewSession(refreshToken) {
  if (!renewals.has(refreshToken)) {
    const renewal = supabase.auth.refreshSession({ refresh_token: refreshToken })
      .then(({ data, error }) => (error || !data?.session ? null : data.session))
      .catch(() => null);
    renewals.set(refreshToken, renewal);
    setTimeout(() => renewals.delete(refreshToken), 30 * 1000).unref();
  }
  return renewals.get(refreshToken);
}

/** Who is making this request, renewing an expired session when possible. Null if nobody is signed in. */
async function currentUser(req, res) {
  const token = extractToken(req);
  if (token) {
    const { data, error } = await supabaseAdmin.auth.getUser(token);
    if (!error && data?.user) return { user: data.user, token };
  }
  const refreshToken = req.cookies?.sb_refresh;
  if (typeof refreshToken !== 'string' || !refreshToken) return null;
  const session = await renewSession(refreshToken);
  if (!session) return null;
  const { data, error } = await supabaseAdmin.auth.getUser(session.access_token);
  if (error || !data?.user) return null;
  setSessionCookies(res, session);
  return { user: data.user, token: session.access_token };
}

const requireAuth = asyncHandler(async (req, res, next) => {
  const session = await currentUser(req, res);
  if (!session) {
    const signedInBefore = extractToken(req) || req.cookies?.sb_refresh;
    return res.status(401).json({ success: false, message: signedInBefore ? 'Session expired or invalid. Please log in again.' : 'Authentication required. Please log in.' });
  }
  const { user, token } = session;
  const role = await roleFor(user);
  if (!role) {
    return res.status(403).json({ success: false, message: 'This account is not an administrator.' });
  }

  req.user = user;
  req.token = token;
  req.role = role;
  req.permissions = ROLE_PERMISSIONS[role];
  next();
});

/** Use after requireAuth. Each sensitive route names the permission it needs. */
function requirePermission(permission) {
  return (req, res, next) => {
    if (req.permissions && req.permissions.includes(permission)) return next();
    res.status(403).json({ success: false, message: "Your role doesn't allow this." });
  };
}

// For pages (not JSON APIs): redirect to the login page instead of
// returning a JSON 401, since a browser is navigating directly.
const requireAuthPage = asyncHandler(async (req, res, next) => {
  const session = await currentUser(req, res);
  const role = session ? await roleFor(session.user) : null;
  if (!role) return res.redirect('/admin/login.html');

  req.user = session.user;
  req.token = session.token;
  req.role = role;
  req.permissions = ROLE_PERMISSIONS[role];
  next();
});

module.exports = { setSessionCookies, clearSessionCookies, renewSession, requireAuth, requireAuthPage, requirePermission, roleFor, ROLE_PERMISSIONS };
