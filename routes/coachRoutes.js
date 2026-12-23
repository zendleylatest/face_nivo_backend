const express = require("express");
const { coach } = require("../controllers/coachController");

const { authenticate } = require("../middlewares/authMiddleware");

const router = express.Router();
// Every app user has an account (guest accounts included): the token links
// usage to the user so monthly / daily limits and bans apply.
router.post("/", authenticate, coach);

module.exports = router;
