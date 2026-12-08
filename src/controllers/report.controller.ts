import { Request, Response } from 'express';
import prisma from '../lib/prisma';

export const getReportDashboard = async (req: Request, res: Response) => {
  try {
    const totalQRs = await prisma.qrCode.count();
    
    // Group by status
    const statusCountsRaw = await prisma.qrCode.groupBy({
      by: ['status'],
      _count: true
    });
    
    const statusCounts = statusCountsRaw.reduce((acc, curr) => {
      acc[curr.status] = curr._count;
      return acc;
    }, {} as Record<string, number>);

    const available = statusCounts['AVAILABLE'] || 0;
    const assigned = statusCounts['ASSIGNED'] || 0;
    const active = statusCounts['ACTIVE'] || 0;
    const blocked = statusCounts['BLOCKED'] || 0;
    const expired = statusCounts['EXPIRED'] || 0;
    const replaced = statusCounts['REPLACED'] || 0;

    const totalSold = assigned + active + blocked + expired + replaced;

    const totalCustomers = await prisma.customer.count();
    const activeCustomers = await prisma.customer.count({ where: { status: 'ACTIVE' } });
    const inactiveCustomers = totalCustomers - activeCustomers;

    const totalVehicles = await prisma.vehicle.count();

    // 1 card = ₹499
    const PRICE_PER_CARD = 499;
    const salesCount = active;
    const salesRevenue = salesCount * PRICE_PER_CARD;

    // Fetch all batches with detailed breakdown in ascending order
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

    // Most sold batch
    const topBatch = batchSummaries.length > 0 
      ? [...batchSummaries].sort((a, b) => b.sold - a.sold)[0]
      : null;

    res.json({
      metrics: {
        totalQRs,
        totalSold,
        available,
        assignedPending: assigned,
        active,
        blocked,
        expired,
        replaced,
        salesCount,
        pricePerCard: PRICE_PER_CARD,
        salesRevenue,
        totalCustomers,
        activeCustomers,
        inactiveCustomers,
        totalVehicles
      },
      topBatch: topBatch ? {
        batch_code: topBatch.batch_code,
        sold_count: topBatch.sold
      } : null,
      batchSummaries
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to generate report' });
  }
};

