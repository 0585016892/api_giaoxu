const ADMIN_ROLES = ["admin", "admin_catechist"];

exports.requireLuckyAdmin = (req, res, next) => {
  const role = req.user?.role;

  if (!role || !ADMIN_ROLES.includes(role)) {
    return res.status(403).json({
      success: false,
      code: "LUCKY_FORBIDDEN",
      message: "Bạn không có quyền quản trị Lộc Xuân",
    });
  }

  next();
};
