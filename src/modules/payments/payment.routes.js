import { Router } from "express";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { paymentWebhook } from "./payment.controller.js";

const router = Router();

router.post("/webhook", asyncHandler(paymentWebhook));

export default router;