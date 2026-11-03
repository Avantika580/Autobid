function requireRole(...roles) {
  return (req, res, next) => {
    const user = req.session && req.session.user;
    if (!user) return res.status(401).json({ error: "Login required" });
    if (roles.length && !roles.includes(user.role)) {
      return res.status(403).json({ error: "Not allowed for your role" });
    }
    next();
  };
}

// For HTML pages: send visitors without the right role to the login page.
function pageGuard(...roles) {
  return (req, res, next) => {
    const user = req.session && req.session.user;
    if (!user || (roles.length && !roles.includes(user.role))) {
      return res.redirect("/login.html");
    }
    next();
  };
}

module.exports = { requireRole, pageGuard };
