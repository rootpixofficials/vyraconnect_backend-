import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { PrismaClient } from '@prisma/client';
import customerRoutes from './routes/customer.routes';
import vehicleRoutes from './routes/vehicle.routes';
import emergencyRoutes from './routes/emergency.routes';
import reportRoutes from './routes/report.routes';
import qrRoutes from './routes/qr.routes';
import batchRoutes from './routes/batch.routes';
import scanRoutes from './routes/scan.routes';
import exotelRoutes from './routes/exotel.routes';
import authRoutes from './routes/auth.routes';
import profileRoutes from './routes/profile.routes';
import userRoutes from './routes/user.routes';
import { registerCustomer, loginFlexible, adminLogin } from './controllers/auth.controller';
import { updateOwnVehicle } from './controllers/vehicle.controller';
import { requireAdmin, requireCustomerOrAdmin, jwtSecret } from './lib/auth';
import { limitByIp } from './lib/rateLimit';

dotenv.config();
jwtSecret(); // fail fast if JWT_SECRET is missing

const app = express();
const prisma = new PrismaClient();
const PORT = process.env.PORT || 5000;

// Behind nginx → Apache on the same host: trust loopback proxies so req.ip is the client.
app.set('trust proxy', 'loopback');
app.disable('x-powered-by');

// Browsers may call the API only from Vyra's own sites. Apps, servers and
// Exotel send no Origin header and are unaffected.
const allowedOrigins = [
  /^https:\/\/(www\.)?vyraconnect\.in$/,
  /^https:\/\/[a-z0-9-]+\.cloudwaysapps\.com$/,
  /^http:\/\/localhost(:\d+)?$/
];
app.use(cors({
  origin: (origin, cb) => cb(null, !origin || allowedOrigins.some((re) => re.test(origin))),
  credentials: false
}));
app.use(express.json({ limit: '200kb' }));
app.use(express.urlencoded({ extended: false, limit: '200kb' }));

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

// General abuse limit per IP across the API.
app.use('/api', limitByIp('api', 600, 5 * 60 * 1000));

app.get('/api/health', (req, res) => {
  res.json({ 
    status: 'ok', 
    message: 'Vyra Connect API is running',
    version: '1.0.0'
  });
});

// Admin login (public) and every other /api/admin route (staff token required)
app.post('/api/admin/login', adminLogin);
app.use('/api/admin', (req, res, next) => (req.path === '/login' ? next() : requireAdmin(req, res, next)));

// Admin Routes
app.use('/api/admin/customers', customerRoutes);
app.use('/api/admin/vehicles', vehicleRoutes);
app.use('/api/admin/emergency', emergencyRoutes);
app.use('/api/admin/reports', reportRoutes);
app.use('/api/admin/qr', qrRoutes);
app.use('/api/admin/qr-batches', batchRoutes);

// Public Scanner Route
app.use('/api/scan', scanRoutes);

// Dedicated Emergency Contacts Management API (a customer's own contacts, or staff)
app.use('/api/emergency-contacts', requireCustomerOrAdmin, emergencyRoutes);

// Exotel Programmable Connect Dynamic Webhook & Session API
app.use('/api/exotel', exotelRoutes);

// Authentication & Session Routes (OTP send/verify are also limited per number inside)
app.use('/api/auth/otp', limitByIp('otp', 40, 60 * 60 * 1000));
app.use('/api/auth/login', limitByIp('otp', 40, 60 * 60 * 1000));
app.use('/api/auth', authRoutes);

// A customer edits one of their own vehicles
app.patch('/api/customer/vehicles/:id', requireCustomerOrAdmin, updateOwnVehicle);

// User & Customer Profile Routes (handles GET /api/user/:userId, /api/users/:userId, /api/customer/:id)
// Register needs an OTP proof (checked inside); everything else needs a session.
const userGuard = (req: express.Request, res: express.Response, next: express.NextFunction) =>
  (req.method === 'POST' && (req.path === '/register' || req.path === '/login') ? next() : requireCustomerOrAdmin(req, res, next));
app.use('/api/customer/profile', requireCustomerOrAdmin, profileRoutes);
app.use('/api/profile', requireCustomerOrAdmin, profileRoutes);
app.use('/api/user', userGuard, userRoutes);
app.use('/api/users', userGuard, userRoutes);
app.use('/api/customer', userGuard, userRoutes);
app.use('/api/customers', userGuard, userRoutes);

// Direct Top-Level Login & Register Aliases
app.post('/api/register', registerCustomer);
app.post('/api/login', loginFlexible);

// Dashboard Stats Route
app.get('/api/admin/dashboard', async (req, res) => {
  try {
    const totalCustomers = await prisma.customer.count();
    const totalQRs = await prisma.qrCode.count();
    const activeQRs = await prisma.qrCode.count({ where: { status: 'ACTIVE' } });
    const totalVehicles = await prisma.vehicle.count();
    
    // 1 card = ₹499
    const PRICE_PER_CARD = 499;
    const salesCount = activeQRs;
    const salesRevenue = salesCount * PRICE_PER_CARD;

    // Fetch batches with sales and inventory breakdown in ascending order
    const allBatches = await prisma.qrBatch.findMany({
      orderBy: { created_at: 'asc' },
      include: {
        _count: {
          select: { qr_codes: true }
        }
      }
    });

    const batchSummaries = await Promise.all(
      allBatches.map(async (batch) => {
        const batchActive = await prisma.qrCode.count({
          where: { batch_id: batch.id, status: 'ACTIVE' }
        });
        const batchAvailable = await prisma.qrCode.count({
          where: { batch_id: batch.id, status: 'AVAILABLE' }
        });
        const batchBlocked = await prisma.qrCode.count({
          where: { batch_id: batch.id, status: 'BLOCKED' }
        });
        const batchTotal = batch._count.qr_codes || batch.quantity;

        return {
          id: batch.id,
          batch_code: batch.batch_code,
          product_type: batch.product_type,
          total: batchTotal,
          sold: batchActive,
          available: batchAvailable,
          blocked: batchBlocked,
          revenue: batchActive * PRICE_PER_CARD,
          status: batch.status,
          created_at: batch.created_at
        };
      })
    );

    // Fetch recent QR assignments
    const recentAssignments = await prisma.qrCode.findMany({
      where: { status: 'ACTIVE' },
      orderBy: { activated_at: 'desc' },
      take: 5,
      include: { customer: true }
    });

    res.json({ 
      totalCustomers,
      totalQRs,
      activeQRs,
      totalVehicles,
      salesCount,
      pricePerCard: PRICE_PER_CARD,
      salesRevenue,
      batchSummaries,
      recentAssignments: recentAssignments.map(qr => ({
        id: qr.id,
        serial: qr.qr_serial,
        customerName: qr.customer?.full_name || 'Unknown',
        status: qr.status
      }))
    });
  } catch (error) {
    console.error('Dashboard stats error:', error);
    res.status(500).json({ error: 'Database connection error' });
  }
});

app.listen(PORT, () => {
  console.log(`🚀 Backend Server running on http://localhost:${PORT}`);
});

