import { Request, Response } from 'express';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { readAuth, signCustomerToken, signAdminToken, signRegistrationToken, verifyRegistrationToken, hashOtp, safeEqual } from '../lib/auth';
import { hit, clientIp } from '../lib/rateLimit';
import { sendWhatsAppOtp } from '../lib/whatsapp';
import prisma from '../lib/prisma';

/**
 * Normalizes input phone/mobile to standard 10-digit number.
 * Handles +91, 91, leading 0s, spaces, dashes, etc.
 */
export function normalizeMobile(input?: string): string {
  if (!input) return '';
  let cleaned = String(input).replace(/\D/g, '');
  
  // Strip leading 0s if length > 10
  while (cleaned.length > 10 && cleaned.startsWith('0')) {
    cleaned = cleaned.substring(1);
  }
  // Strip India country code 91 if length is 12
  if (cleaned.length === 12 && cleaned.startsWith('91')) {
    cleaned = cleaned.substring(2);
  }
  // If still longer than 10, slice the last 10 digits
  if (cleaned.length > 10) {
    cleaned = cleaned.slice(-10);
  }
  return cleaned;
}

/**
 * Generates all search variations for a mobile number (+91, 91, 0, raw, clean).
 */
export function getMobileVariants(input?: string): string[] {
  if (!input) return [];
  const raw = String(input).trim();
  const normalized = normalizeMobile(raw);
  const variants = new Set<string>();
  if (raw) variants.add(raw);
  if (normalized) {
    variants.add(normalized);
    variants.add(`+91${normalized}`);
    variants.add(`91${normalized}`);
    variants.add(`0${normalized}`);
    variants.add(`+91 ${normalized}`);
  }
  return Array.from(variants);
}

/**
 * Robustly finds customer by mobile number across all country code & formatting variants.
 * If found and the stored mobile isn't clean 10-digits, auto-updates it in the DB.
 */
export async function findCustomerByMobile(input?: string, includeRelations = true) {
  if (!input) return null;
  const raw = String(input).trim();
  const normalized = normalizeMobile(raw);
  const variants = getMobileVariants(raw);

  const includeConfig = includeRelations ? {
    vehicles: {
      select: {
        id: true,
        vehicle_type: true,
        registration_number: true,
        make: true,
        model: true,
        variant: true,
        color: true,
        manufacturing_year: true,
        fuel_type: true,
        status: true,
        created_at: true
      }
    },
    emergency_contacts: {
      select: {
        id: true,
        name: true,
        relationship: true,
        mobile: true,
        priority: true,
        is_primary: true,
        status: true
      }
    },
    qr_codes: {
      select: {
        id: true,
        qr_serial: true,
        qr_token: true,
        qr_url: true,
        status: true,
        activated_at: true,
        expires_at: true
      }
    }
  } : undefined;

  let customer = await prisma.customer.findFirst({
    where: {
      OR: [
        { mobile: { in: variants } },
        ...(normalized ? [{ mobile: { endsWith: normalized } }] : [])
      ]
    },
    include: includeConfig
  });

  // Auto-normalize stored mobile if needed
  if (customer && normalized && customer.mobile !== normalized) {
    try {
      await prisma.customer.update({
        where: { id: customer.id },
        data: { mobile: normalized }
      });
      customer.mobile = normalized;
    } catch {
      // Ignore unique constraint race condition
    }
  }

  return customer;
}

/**
 * Standardizes customer object with universal aliases (name, phone, userId).
 */
export function formatCustomerResponse(customer: any) {
  if (!customer) return null;
  return {
    id: customer.id,
    userId: customer.id,
    customer_code: customer.customer_code,
    full_name: customer.full_name,
    name: customer.full_name,
    mobile: customer.mobile,
    phone: customer.mobile,
    email: customer.email,
    profile_image: customer.profile_image,
    address: customer.address,
    city: customer.city,
    state: customer.state,
    pincode: customer.pincode,
    status: customer.status,
    otp_verified: Boolean(customer.otp_verified),
    created_at: customer.created_at,
    updated_at: customer.updated_at,
    vehicles: customer.vehicles || [],
    emergency_contacts: customer.emergency_contacts || [],
    qr_codes: customer.qr_codes || []
  };
}


// ───────────────────────────── OTP login (WhatsApp) ─────────────────────────────

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const OTP_RESEND_GAP_MS = 30 * 1000;
const OTP_MAX_PER_HOUR = 5;

/** Indian mobile: 10 digits starting 6-9. */
export function isValidIndianMobile(mobile: string): boolean {
  return /^[6-9]\d{9}$/.test(mobile);
}

/**
 * The store-review account (Google Play / App Store reviewers): a fixed
 * number and OTP from .env, no WhatsApp message. Off when REVIEW_MOBILE is unset.
 */
function reviewLogin(mobile: string): string | null {
  const reviewMobile = normalizeMobile(process.env.REVIEW_MOBILE || '');
  const reviewOtp = (process.env.REVIEW_OTP || '').trim();
  if (reviewMobile && reviewOtp && mobile === reviewMobile) return reviewOtp;
  return null;
}

/**
 * POST /api/auth/otp/send  { mobile }
 * Sends a 6-digit OTP to the number on WhatsApp. The OTP is never returned.
 */
export const sendOtp = async (req: Request, res: Response) => {
  try {
    const rawMobile = req.body.mobile || req.body.phone || req.body.username;
    const purpose = String(req.body.purpose || 'LOGIN').slice(0, 20);

    if (!rawMobile) {
      return res.status(400).json({ success: false, error: 'Mobile number is required' });
    }
    const mobile = normalizeMobile(rawMobile);
    if (!isValidIndianMobile(mobile)) {
      return res.status(400).json({ success: false, error: 'Please enter a valid 10-digit mobile number' });
    }

    // Per-IP and per-number limits.
    const ipLimit = hit(`otp-ip:${clientIp(req)}`, 20, 60 * 60 * 1000);
    if (!ipLimit.ok) {
      return res.status(429).json({ success: false, error: 'Too many OTP requests. Please try again later.', reason: 'RATE_LIMITED' });
    }
    const reviewOtp = reviewLogin(mobile);
    // The store-review number sends no message, so reviewers aren't held to the per-number limits.
    const lastHour = reviewOtp ? [] : await prisma.otpVerification.findMany({
      where: { mobile, created_at: { gt: new Date(Date.now() - 60 * 60 * 1000) } },
      orderBy: { created_at: 'desc' },
      select: { created_at: true }
    });
    if (lastHour.length && Date.now() - lastHour[0].created_at.getTime() < OTP_RESEND_GAP_MS) {
      const wait = Math.ceil((OTP_RESEND_GAP_MS - (Date.now() - lastHour[0].created_at.getTime())) / 1000);
      return res.status(429).json({ success: false, error: `Please wait ${wait} seconds before requesting another OTP.`, reason: 'RATE_LIMITED' });
    }
    if (lastHour.length >= OTP_MAX_PER_HOUR) {
      return res.status(429).json({ success: false, error: 'Too many OTP requests for this number. Please try again in an hour.', reason: 'RATE_LIMITED' });
    }

    const customer = await findCustomerByMobile(mobile, false);
    const otp = reviewOtp ?? crypto.randomInt(100000, 1000000).toString();

    const record = await prisma.otpVerification.create({
      data: {
        mobile,
        otp_hash: hashOtp(mobile, otp),
        purpose,
        expires_at: new Date(Date.now() + OTP_TTL_MS),
        attempts: 0
      }
    });

    if (!reviewOtp) {
      const sent = await sendWhatsAppOtp(mobile, otp);
      if (!sent.ok) {
        await prisma.otpVerification.delete({ where: { id: record.id } }).catch(() => undefined);
        return res.status(502).json({
          success: false,
          error: 'We could not send the OTP on WhatsApp. Please check the number is on WhatsApp and try again.',
          reason: 'OTP_DELIVERY_FAILED'
        });
      }
    }

    return res.status(200).json({
      success: true,
      message: `OTP sent on WhatsApp to +91 ${mobile.slice(0, 2)}******${mobile.slice(-2)}`,
      mobile,
      channel: 'whatsapp',
      otp_length: otp.length,
      user_exists: !!customer,
      is_existing_user: !!customer,
      expires_in_seconds: OTP_TTL_MS / 1000,
      resend_after_seconds: OTP_RESEND_GAP_MS / 1000
    });
  } catch (error: any) {
    console.error('Send OTP error:', error);
    return res.status(500).json({ success: false, error: 'Failed to send OTP' });
  }
};

/**
 * POST /api/auth/otp/verify  { mobile, otp }
 * Existing customer → session token. New number → registration_token (30 min) for /auth/register.
 */
export const verifyOtp = async (req: Request, res: Response) => {
  try {
    const rawMobile = req.body.mobile || req.body.phone || req.body.username;
    const otp = String(req.body.otp || req.body.code || '').trim();

    if (!rawMobile || !otp) {
      return res.status(400).json({ success: false, error: 'Mobile number and OTP are required' });
    }
    const mobile = normalizeMobile(rawMobile);
    if (!isValidIndianMobile(mobile) || !/^\d{4,6}$/.test(otp)) {
      return res.status(400).json({ success: false, error: 'Invalid or expired OTP. Please try again.', reason: 'OTP_INVALID' });
    }

    const ipLimit = hit(`otp-verify-ip:${clientIp(req)}`, 60, 60 * 60 * 1000);
    if (!ipLimit.ok) {
      return res.status(429).json({ success: false, error: 'Too many attempts. Please try again later.', reason: 'RATE_LIMITED' });
    }

    const latestOtp = await prisma.otpVerification.findFirst({
      where: { mobile, verified_at: null, expires_at: { gt: new Date() } },
      orderBy: { created_at: 'desc' }
    });

    if (!latestOtp) {
      return res.status(400).json({ success: false, error: 'OTP expired. Please request a new one.', reason: 'OTP_EXPIRED' });
    }
    if (latestOtp.attempts >= OTP_MAX_ATTEMPTS) {
      return res.status(429).json({ success: false, error: 'Too many wrong attempts. Please request a new OTP.', reason: 'OTP_LOCKED' });
    }
    if (!safeEqual(latestOtp.otp_hash, hashOtp(mobile, otp))) {
      await prisma.otpVerification.update({ where: { id: latestOtp.id }, data: { attempts: { increment: 1 } } });
      const left = OTP_MAX_ATTEMPTS - latestOtp.attempts - 1;
      return res.status(400).json({
        success: false,
        error: left > 0 ? `Incorrect OTP. ${left} attempt${left === 1 ? '' : 's'} left.` : 'Too many wrong attempts. Please request a new OTP.',
        reason: 'OTP_INVALID'
      });
    }

    await prisma.otpVerification.update({ where: { id: latestOtp.id }, data: { verified_at: new Date() } });

    const customer = await findCustomerByMobile(mobile, true);

    if (!customer) {
      const frontendBaseUrl = process.env.FRONTEND_URL ? process.env.FRONTEND_URL.replace(/\/scan$/, '') : 'https://vyraconnect.in';
      return res.status(200).json({
        success: true,
        is_existing_user: false,
        action_required: 'REGISTER',
        message: 'OTP verified. Please complete your registration.',
        mobile,
        registration_token: signRegistrationToken(mobile),
        registration_url: `${frontendBaseUrl}/scan?mobile=${encodeURIComponent(mobile)}&action=register`
      });
    }

    if (customer.status && customer.status !== 'ACTIVE') {
      return res.status(403).json({ success: false, error: 'This account is not active. Please contact support.', reason: 'ACCOUNT_INACTIVE' });
    }

    if (!customer.otp_verified) {
      await prisma.customer.update({ where: { id: customer.id }, data: { otp_verified: true } });
      customer.otp_verified = true;
    }

    const formatted = formatCustomerResponse(customer);
    return res.status(200).json({
      success: true,
      is_existing_user: true,
      message: 'OTP verified successfully. Login successful.',
      token: signCustomerToken(customer),
      user: formatted,
      customer: formatted,
      data: formatted
    });
  } catch (error: any) {
    console.error('Verify OTP error:', error);
    return res.status(500).json({ success: false, error: 'Failed to verify OTP' });
  }
};

// ───────────────────────────── Registration ─────────────────────────────

const PLATE_STATE = /^[A-Z]{2}\d{1,2}[A-Z]{0,3}\d{1,4}$/;
const PLATE_BH = /^\d{2}BH\d{4}[A-Z]{1,2}$/;

export function cleanPlate(input: unknown): string {
  return String(input || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

export function isValidPlate(plate: string): boolean {
  return PLATE_STATE.test(plate) || PLATE_BH.test(plate);
}

function clip(value: unknown, max: number): string | null {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  return s ? s.slice(0, max) : null;
}

/**
 * POST /api/auth/register (also /api/register, /api/user/register)
 * Creates the customer (or, for a logged-in customer, adds to their account),
 * their vehicle, primary emergency contact, and links the QR tag.
 *
 * Proof of the mobile number is required: the customer's session token, or the
 * registration_token from /auth/otp/verify.
 */
export const registerCustomer = async (req: Request, res: Response) => {
  try {
    const {
      fullName, name, mobile: rawMobile, phone, email, address, city, state, pincode,
      vehicleType, registrationNumber, make, model, color,
      emergencyName, emergencyMobile, emergencyRelationship,
      token, qr_token
    } = req.body;

    // 1. Who is registering?
    const session = readAuth(req);
    let mobile: string;
    if (session?.kind === 'customer') {
      mobile = normalizeMobile(session.mobile);
      const bodyMobile = normalizeMobile(rawMobile || phone || '');
      if (bodyMobile && bodyMobile !== mobile) {
        return res.status(403).json({ success: false, error: 'You can only register vehicles to your own account.' });
      }
    } else {
      const registrationMobile = verifyRegistrationToken(req.body.registration_token || req.headers['x-registration-token']);
      if (!registrationMobile) {
        return res.status(401).json({
          success: false,
          error: 'Please verify your mobile number with the OTP first.',
          reason: 'OTP_REQUIRED'
        });
      }
      mobile = registrationMobile;
      const bodyMobile = normalizeMobile(rawMobile || phone || '');
      if (bodyMobile && bodyMobile !== mobile) {
        return res.status(403).json({ success: false, error: 'The mobile number does not match the verified number.' });
      }
    }

    let customer: any = await findCustomerByMobile(mobile, true);
    const isNewCustomer = !customer;

    // 2. Validate input before writing anything.
    const customerName = String(fullName || name || '').trim();
    if (isNewCustomer && customerName.length < 3) {
      return res.status(400).json({ success: false, error: 'Full name must be at least 3 letters' });
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim())) {
      return res.status(400).json({ success: false, error: 'Please enter a valid email address' });
    }
    if (pincode && !/^[1-9]\d{5}$/.test(String(pincode).trim())) {
      return res.status(400).json({ success: false, error: 'Please enter a valid 6-digit PIN code' });
    }

    let plate = '';
    let existingVehicle: any = null;
    if (registrationNumber && String(registrationNumber).trim()) {
      plate = cleanPlate(registrationNumber);
      if (!isValidPlate(plate)) {
        return res.status(400).json({ success: false, error: 'Invalid vehicle number. Use a format like KL55AB1234 or 24BH1234AA.' });
      }
      existingVehicle = await prisma.vehicle.findFirst({
        where: { registration_number: { in: [plate, String(registrationNumber).trim().toUpperCase()] } }
      });
      if (existingVehicle && (!customer || existingVehicle.customer_id !== customer.id)) {
        return res.status(409).json({
          success: false,
          error: 'This vehicle is already registered to another account. Please contact support.',
          reason: 'VEHICLE_TAKEN'
        });
      }
    }

    let cleanEmergency = '';
    if (emergencyName && emergencyMobile) {
      cleanEmergency = normalizeMobile(emergencyMobile);
      if (!isValidIndianMobile(cleanEmergency)) {
        return res.status(400).json({ success: false, error: 'Please enter a valid 10-digit emergency contact number' });
      }
      if (cleanEmergency === mobile) {
        return res.status(400).json({ success: false, error: 'The emergency contact must be a different number from your own' });
      }
    }

    const targetToken = token || qr_token;
    let qr: any = null;
    if (targetToken) {
      qr = await prisma.qrCode.findUnique({ where: { qr_token: String(targetToken) } });
      if (!qr) {
        return res.status(404).json({ success: false, error: 'This QR tag was not found.', reason: 'QR_NOT_FOUND' });
      }
      if (['BLOCKED', 'EXPIRED', 'REPLACED'].includes(qr.status)) {
        return res.status(400).json({ success: false, error: `This QR tag cannot be used (status: ${qr.status}).`, reason: 'QR_UNAVAILABLE' });
      }
      if (qr.customer_id && (!customer || qr.customer_id !== customer.id)) {
        return res.status(409).json({ success: false, error: 'This QR tag is already linked to another account.', reason: 'QR_TAKEN' });
      }
    }

    // 3. Write.
    const now = new Date();
    if (customer) {
      const updateData: any = { otp_verified: true };
      if (customerName.length >= 3) updateData.full_name = customerName.slice(0, 100);
      if (email && !customer.email) updateData.email = clip(email, 150);
      if (address && !customer.address) updateData.address = clip(address, 300);
      if (city && !customer.city) updateData.city = clip(city, 80);
      if (state && !customer.state) updateData.state = clip(state, 80);
      if (pincode && !customer.pincode) updateData.pincode = clip(pincode, 6);
      await prisma.customer.update({ where: { id: customer.id }, data: updateData });
    } else {
      customer = await prisma.customer.create({
        data: {
          customer_code: `CUST-${crypto.randomInt(100000, 1000000)}`,
          full_name: customerName.slice(0, 100),
          mobile,
          email: clip(email, 150),
          address: clip(address, 300),
          city: clip(city, 80),
          state: clip(state, 80),
          pincode: clip(pincode, 6),
          otp_verified: true,
          status: 'ACTIVE'
        }
      });
    }

    if (plate && !existingVehicle) {
      await prisma.vehicle.create({
        data: {
          customer_id: customer.id,
          vehicle_type: clip(vehicleType, 40) || 'Four Wheeler',
          registration_number: plate,
          make: clip(make, 60),
          model: clip(model, 60),
          color: clip(color, 40),
          status: 'ACTIVE'
        }
      });
    }

    if (cleanEmergency) {
      const existingContact = await prisma.emergencyContact.findFirst({
        where: { customer_id: customer.id, mobile: cleanEmergency }
      });
      if (!existingContact) {
        const hasPrimary = await prisma.emergencyContact.count({ where: { customer_id: customer.id, is_primary: true } });
        await prisma.emergencyContact.create({
          data: {
            customer_id: customer.id,
            name: String(emergencyName).trim().slice(0, 100),
            relationship: clip(emergencyRelationship, 40) || 'Family',
            mobile: cleanEmergency,
            is_primary: hasPrimary === 0
          }
        });
      }
    }

    if (qr && qr.customer_id !== customer.id) {
      const expiresAt = new Date(now);
      expiresAt.setFullYear(expiresAt.getFullYear() + 10);
      await prisma.qrCode.update({
        where: { id: qr.id },
        data: { customer_id: customer.id, status: 'ACTIVE', activated_at: now, expires_at: expiresAt }
      });
      await prisma.qrAuditLog.create({
        data: {
          qr_id: qr.id,
          customer_id: customer.id,
          action: 'ACTIVATED',
          reason: isNewCustomer ? 'Customer registration (app)' : 'Tag added by customer (app)',
          old_status: qr.status,
          new_status: 'ACTIVE'
        }
      });
    }

    const refreshed = await findCustomerByMobile(customer.mobile, true);
    const formatted = formatCustomerResponse(refreshed || customer);

    return res.status(200).json({
      success: true,
      message: 'Account registered and activated successfully',
      token: signCustomerToken(refreshed || customer),
      user: formatted,
      customer: formatted,
      data: formatted
    });
  } catch (error: any) {
    console.error('Customer registration error:', error);
    return res.status(500).json({ success: false, error: 'Registration failed. Please try again.' });
  }
};

// ───────────────────────────── Login (staff password / OTP) ─────────────────────────────

/**
 * POST /api/auth/login or POST /api/login
 * { mobile, otp } → verifyOtp · { username, password } → staff login · { mobile } → sendOtp
 */
export const loginFlexible = async (req: Request, res: Response) => {
  if (req.body.otp || req.body.code) {
    return verifyOtp(req, res);
  }
  if (req.body.password && (req.body.username || req.body.mobile)) {
    return adminLogin(req, res);
  }
  if (req.body.mobile || req.body.phone) {
    return sendOtp(req, res);
  }
  return res.status(400).json({
    success: false,
    error: 'Please provide mobile number to receive OTP, or credentials to login'
  });
};

/**
 * POST /api/admin/login  { username, password }
 * Staff login: returns a 12-hour admin token. Never returns the password hash.
 */
export const adminLogin = async (req: Request, res: Response) => {
  try {
    const identifier = String(req.body.username || req.body.mobile || '').trim();
    const password = String(req.body.password || '');
    if (!identifier || !password) {
      return res.status(400).json({ success: false, message: 'Username and password are required', error: 'Username and password are required' });
    }
    const limit = hit(`admin-login:${clientIp(req)}`, 10, 15 * 60 * 1000);
    if (!limit.ok) {
      return res.status(429).json({ success: false, message: 'Too many login attempts. Try again later.', error: 'Too many login attempts. Try again later.' });
    }

    const user = await prisma.user.findFirst({ where: { OR: [{ username: identifier }, { mobile: identifier }] } });
    const isMatch = user ? await bcrypt.compare(password, user.password_hash) : false;
    if (!user || !isMatch || (user.status && user.status !== 'ACTIVE')) {
      return res.status(401).json({ success: false, message: 'Invalid credentials', error: 'Invalid credentials' });
    }

    await prisma.user.update({ where: { id: user.id }, data: { last_login_at: new Date() } }).catch(() => undefined);

    return res.status(200).json({
      success: true,
      token: signAdminToken(user),
      expires_in_seconds: 12 * 60 * 60,
      user: { id: user.id, name: user.name, username: user.username, role: user.role }
    });
  } catch (error) {
    console.error('Admin login error:', error);
    return res.status(500).json({ success: false, message: 'Server error', error: 'Server error' });
  }
};

// ───────────────────────────── User lookup ─────────────────────────────

const customerRelations = {
  vehicles: {
    select: {
      id: true, vehicle_type: true, registration_number: true, make: true, model: true, variant: true,
      color: true, manufacturing_year: true, fuel_type: true, status: true, created_at: true
    }
  },
  emergency_contacts: {
    select: { id: true, name: true, relationship: true, mobile: true, priority: true, is_primary: true, status: true }
  },
  qr_codes: {
    select: { id: true, qr_serial: true, qr_token: true, qr_url: true, status: true, activated_at: true, expires_at: true }
  }
};

/**
 * GET /api/user/:userId, /api/user, /api/auth/me …
 * A customer gets only their own record; staff may look up anyone.
 */
export const getUserById = async (req: Request, res: Response) => {
  try {
    const auth = req.auth || readAuth(req);
    if (!auth) {
      return res.status(401).json({ success: false, error: 'Please log in to continue', reason: 'UNAUTHORIZED' });
    }

    const rawId = req.params.userId || req.params.id || req.query.userId || req.query.id;
    const identifier = rawId ? String(rawId).trim() : '';

    if (auth.kind === 'customer') {
      const customer = await prisma.customer.findUnique({ where: { id: auth.customerId }, include: customerRelations });
      if (!customer) return res.status(404).json({ success: false, error: 'Account not found', reason: 'NOT_REGISTERED' });
      const own = [customer.id, customer.customer_code, customer.mobile];
      if (identifier && !own.includes(identifier) && normalizeMobile(identifier) !== customer.mobile) {
        return res.status(403).json({ success: false, error: 'You can only view your own account' });
      }
      const formatted = formatCustomerResponse(customer);
      return res.status(200).json({ success: true, user: formatted, customer: formatted, data: formatted });
    }

    // Staff
    if (!identifier) {
      const me = await prisma.user.findUnique({
        where: { id: auth.userId },
        select: { id: true, name: true, username: true, mobile: true, role: true, status: true, created_at: true }
      });
      return res.status(200).json({ success: true, user: me, data: me });
    }

    let customer: any = await prisma.customer.findUnique({ where: { id: identifier }, include: customerRelations }).catch(() => null);
    if (!customer) {
      customer = await prisma.customer.findUnique({ where: { customer_code: identifier }, include: customerRelations }).catch(() => null);
    }
    if (!customer) customer = await findCustomerByMobile(identifier, true);
    if (customer) {
      const formatted = formatCustomerResponse(customer);
      return res.status(200).json({ success: true, user: formatted, customer: formatted, data: formatted });
    }

    return res.status(404).json({ success: false, error: 'User not found' });
  } catch (error: any) {
    console.error('Get user by id error:', error);
    return res.status(500).json({ success: false, error: 'Failed to retrieve user' });
  }
};
