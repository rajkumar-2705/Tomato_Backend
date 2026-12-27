import { Router } from "express";

import { authenticate } from "../../middleware/auth.middleware.js";
import { authorize } from "../../middleware/authorize.middleware.js";
import { asyncHandler } from "../../utils/asyncHandler.js";

import {
    updateRiderLocation,
    getRiderOffers,
    acceptRiderOffer,
    rejectRiderOffer
} from "./rider.controller.js";
import {
    validateLocation,
    validateRiderId,
    validateOfferId
} from "./rider.validation.js";

const router = Router();

router.post(
    "/:id/location",
    authenticate,
    authorize("rider"),
    validateRiderId,
    validateLocation,
    asyncHandler(updateRiderLocation)
);

router.get(
    "/:id/offers",
    authenticate,
    authorize("rider", "admin"),
    validateRiderId,
    asyncHandler(getRiderOffers)
);

router.post(
    "/:id/offers/:offerId/accept",
    authenticate,
    authorize("rider"),
    validateRiderId,
    validateOfferId,
    asyncHandler(acceptRiderOffer)
);

router.post(
    "/:id/offers/:offerId/reject",
    authenticate,
    authorize("rider"),
    validateRiderId,
    validateOfferId,
    asyncHandler(rejectRiderOffer)
);

export default router;
