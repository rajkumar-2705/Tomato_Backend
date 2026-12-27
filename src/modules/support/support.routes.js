import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { askSupport } from "./support.controller.js";

const router = Router();

router.post("/ask", authenticate, asyncHandler(askSupport));

export default router;
