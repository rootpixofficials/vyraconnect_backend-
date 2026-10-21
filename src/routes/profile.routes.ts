import { Router } from 'express';
import { getProfile, updateProfile } from '../controllers/profile.controller';

const router = Router();

// Profile Endpoints (supports path :id, query ?mobile=.../?id=..., or Bearer token)
router.get('/', getProfile);
router.get('/:id', getProfile);
router.patch('/', updateProfile);
router.patch('/:id', updateProfile);
router.put('/', updateProfile);
router.put('/:id', updateProfile);

export default router;
