import { Request, Response } from 'express';
import prisma from '../lib/prisma';
import { cleanPlate, isValidPlate } from './auth.controller';

const ADMIN_FIELDS = ['customer_id', 'vehicle_type', 'registration_number', 'make', 'model', 'variant', 'color', 'manufacturing_year', 'fuel_type', 'vehicle_image', 'status'];
const CUSTOMER_FIELDS = ['vehicle_type', 'registration_number', 'make', 'model', 'variant', 'color', 'manufacturing_year', 'fuel_type'];

/** Copies only [allowed] keys from the body, trimmed; validates the plate and year. */
function pickVehicleData(body: any, allowed: string[], strictPlate = false): { data?: any; error?: string } {
  const data: any = {};
  for (const key of allowed) {
    if (body?.[key] === undefined) continue;
    const value = body[key];
    if (key === 'manufacturing_year') {
      if (value === null || value === '') { data[key] = null; continue; }
      const year = Number(value);
      if (!Number.isInteger(year) || year < 1950 || year > new Date().getFullYear() + 1) return { error: 'Invalid manufacturing year' };
      data[key] = year;
    } else if (key === 'registration_number') {
      const plate = cleanPlate(value);
      if (strictPlate ? !isValidPlate(plate) : !/^[A-Z0-9]{4,12}$/.test(plate)) return { error: 'Invalid vehicle number. Use a format like KL55AB1234 or 24BH1234AA.' };
      data[key] = plate;
    } else {
      data[key] = value === null ? null : String(value).trim().slice(0, 100) || null;
    }
  }
  if (data.vehicle_type === null) delete data.vehicle_type;
  return { data };
}

async function plateTaken(plate: string | undefined, vehicleId?: string): Promise<boolean> {
  if (!plate) return false;
  const other = await prisma.vehicle.findUnique({ where: { registration_number: plate } });
  return Boolean(other && other.id !== vehicleId);
}

export const getVehicles = async (req: Request, res: Response) => {
  try {
    const vehicles = await prisma.vehicle.findMany({ orderBy: { created_at: 'desc' } });
    res.json(vehicles);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch vehicles' });
  }
};

export const createVehicle = async (req: Request, res: Response) => {
  try {
    // Allows customerId from params (old style) or body
    const customerId = req.params.customerId || req.body.customer_id;
    const picked = pickVehicleData({ ...req.body, customer_id: customerId }, ADMIN_FIELDS);
    if (picked.error) return res.status(400).json({ error: picked.error });
    const data = picked.data;
    if (!data.customer_id) {
      return res.status(400).json({ error: 'Customer ID is required' });
    }
    if (!data.registration_number || !data.vehicle_type) {
      return res.status(400).json({ error: 'Vehicle type and registration number are required' });
    }
    if (await plateTaken(data.registration_number)) {
      return res.status(409).json({ error: 'This vehicle number is already registered' });
    }
    const vehicle = await prisma.vehicle.create({ data });
    res.status(201).json(vehicle);
  } catch (error) {
    res.status(500).json({ error: 'Failed to create vehicle' });
  }
};

export const updateVehicle = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const picked = pickVehicleData(req.body, ADMIN_FIELDS);
    if (picked.error) return res.status(400).json({ error: picked.error });
    if (await plateTaken(picked.data.registration_number, id)) {
      return res.status(409).json({ error: 'This vehicle number is already registered' });
    }
    const vehicle = await prisma.vehicle.update({
      where: { id },
      data: picked.data
    });
    res.json(vehicle);
  } catch (error) {
    res.status(500).json({ error: 'Failed to update vehicle' });
  }
};

/**
 * PATCH /api/customer/vehicles/:id — a logged-in customer edits one of their own vehicles.
 * Body: vehicle_type, registration_number, make, model, variant, color, manufacturing_year, fuel_type.
 */
export const updateOwnVehicle = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await prisma.vehicle.findUnique({ where: { id } });
    const auth = req.auth;
    if (!existing || (auth?.kind === 'customer' && existing.customer_id !== auth.customerId)) {
      return res.status(404).json({ success: false, error: 'Vehicle not found' });
    }
    const picked = pickVehicleData(req.body, CUSTOMER_FIELDS, true);
    if (picked.error) return res.status(400).json({ success: false, error: picked.error });
    if (!Object.keys(picked.data).length) {
      return res.status(400).json({ success: false, error: 'Nothing to update' });
    }
    if (await plateTaken(picked.data.registration_number, id)) {
      return res.status(409).json({ success: false, error: 'This vehicle number is already registered to another account', reason: 'VEHICLE_TAKEN' });
    }
    const vehicle = await prisma.vehicle.update({ where: { id }, data: picked.data });
    await prisma.vehicleRegistrationHistory.create({
      data: {
        vehicle_id: id,
        customer_id: existing.customer_id,
        action: 'UPDATED_BY_CUSTOMER',
        old_data: JSON.stringify({ registration_number: existing.registration_number, vehicle_type: existing.vehicle_type, make: existing.make, model: existing.model, color: existing.color }),
        new_data: JSON.stringify(picked.data),
        performed_by: auth?.kind === 'customer' ? `customer:${auth.customerId}` : `admin:${(auth as any)?.userId}`
      }
    }).catch(() => undefined);
    return res.json({ success: true, message: 'Vehicle updated', vehicle });
  } catch (error) {
    console.error('Update own vehicle error:', error);
    return res.status(500).json({ success: false, error: 'Failed to update vehicle' });
  }
};

export const updateVehicleStatus = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const status = String(req.body?.status || '');
    if (!['ACTIVE', 'INACTIVE', 'BLOCKED'].includes(status)) return res.status(400).json({ error: 'Invalid status' });
    const vehicle = await prisma.vehicle.update({
      where: { id },
      data: { status }
    });
    res.json(vehicle);
  } catch (error) {
    res.status(500).json({ error: 'Failed to update vehicle status' });
  }
};

export const deleteVehicle = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    await prisma.vehicle.delete({ where: { id } });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete vehicle (may have dependent records)' });
  }
};
