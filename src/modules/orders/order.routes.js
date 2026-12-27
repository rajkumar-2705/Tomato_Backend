import { Router } from "express";

import { authenticate } from "../../middleware/auth.middleware.js";
import { authorize } from "../../middleware/authorize.middleware.js";
import { asyncHandler } from "../../utils/asyncHandler.js";

import {
    createOrder,
    updateOrderStatus,
    getOrder
} from "./order.controller.js";

import {
    getOrderTracking,
    streamOrderTracking
} from "./tracking.controller.js";

import {
    createOrderSchema,
    updateOrderStatusSchema,
    validate,
    validateOrderId
} from "./order.validation.js";

const router = Router();

router.post(
    "/",
    authenticate,
    authorize("customer"),
    validate(createOrderSchema),
    asyncHandler(createOrder)
);

router.get(
    "/:id",
    authenticate,
    authorize("customer", "restaurant", "rider", "admin"),
    validateOrderId,
    asyncHandler(getOrder)
);

router.get(
    "/:id/tracking",
    authenticate,
    authorize("customer", "restaurant", "rider", "admin"),
    validateOrderId,
    asyncHandler(getOrderTracking)
);

router.get(
    "/:id/tracking/stream",
    authenticate,
    authorize("customer", "restaurant", "rider", "admin"),
    validateOrderId,
    asyncHandler(streamOrderTracking)
);

router.post(
    "/:id/status",
    authenticate,
    authorize("customer", "restaurant", "rider", "admin"),
    validateOrderId,
    validate(updateOrderStatusSchema),
    asyncHandler(updateOrderStatus)
);

export default router;
