// controllers/authController.js
// Admin authentication is now handled entirely by Supabase Auth — there's
// no local password hashing or JWT-signing here anymore. Supabase issues
// and verifies the session token; we just store it in an httpOnly cookie
// so the dashboard stays logged in between requests.

const { supabase, supabaseAdmin } = require('../config/supabase');
const asyncHandler = require('../utils/asyncHandler');
const { roleFor, setSessionCookies, clearSessionCookies, renewSession, ROLE_PERMISSIONS } = require('../middleware/auth');

function shapeUser(user) {
  return {
    id: user.id,
    name: user.user_metadata?.name || user.email,
    email: user.email,
    created_at: user.created_at
  };
}

exports.login = asyncHandler(async (req, res) => {
  const { email, password } = req.body;

  const { data, error } = await supabase.auth.signInWithPassword({ email, password });
  // Same reply for non-administrators, so this can't be used to probe accounts
  if (error || !data?.session || !(await roleFor(data.user))) {
    return res.status(401).json({ success: false, message: 'Invalid email or password.' });
  }

  setSessionCookies(res, data.session);

  res.json({
    success: true,
    message: 'Logged in successfully.',
    user: shapeUser(data.user)
  });
});

exports.logout = asyncHandler(async (req, res) => {
  // Once the hourly token has lapsed, a renewed one is needed to end the session itself
  const refreshToken = req.cookies?.sb_refresh;
  const renewed = !req.cookies?.sb_token && typeof refreshToken === 'string' && refreshToken ? await renewSession(refreshToken) : null;
  const token = req.cookies?.sb_token || renewed?.access_token;
  if (token) {
    // Best-effort: revoke the session on Supabase's side too, not just
    // locally. Ignored on failure so logout never gets stuck for the user.
    try { await supabaseAdmin.auth.admin.signOut(token); } catch (e) { /* ignore */ }
  }
  clearSessionCookies(res);
  res.json({ success: true, message: 'Logged out.' });
});

exports.me = asyncHandler(async (req, res) => {
  // req.user is already populated by the requireAuth middleware, which
  // verified the token against Supabase — no extra lookup needed here.
  res.json({ success: true, user: { ...shapeUser(req.user), role: req.role, permissions: ROLE_PERMISSIONS[req.role] } });
});
