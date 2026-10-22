import { Router } from 'express';
import { getUserById, registerCustomer, loginFlexible } from '../controllers/auth.controller';
import { updateProfile } from '../controllers/profile.controller';

const router = Router();

// User get endpoints (accepts /:userId, /:id, or /?userId=... / ?id=...)
router.get('/', getUserById);
router.get('/:userId', getUserById);

// Update user profile
router.patch('/', updateProfile);
router.patch('/:userId', updateProfile);
router.put('/', updateProfile);
router.put('/:userId', updateProfile);

// Registration & Login under user router
router.post('/register', registerCustomer);
router.post('/login', loginFlexible);

export default router;
