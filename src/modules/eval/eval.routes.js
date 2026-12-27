import { Router } from "express";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { createEvalActors } from "./eval.controller.js";

const router = Router();

router.post("/actors", asyncHandler(createEvalActors));

export default router;
