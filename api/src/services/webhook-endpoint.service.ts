import { prisma } from "../lib/prisma.js";
import { encryptSecret } from "../utils/crypto.js";
import crypto from "crypto";

export async function getAllEndpoints() {
  return prisma.webhookEndpoint.findMany({
    select: {
      id: true,
      url: true,
      isActive: true,
      rotatedAt: true,
      createdAt: true,
      subscriptions: true,
      _count: {
        select: {
          deliveries: true,
        },
      },
    },
    orderBy: {
      createdAt: "desc",
    },
  });
}

export async function getActiveEndpoints() {
  return prisma.webhookEndpoint.findMany({
    where: {
      isActive: true,
    },
    include: {
      subscriptions: true,
    },
  });
}

export async function getEndpointById(id: string) {
  return prisma.webhookEndpoint.findUnique({
    where: {
      id,
    },
    include: {
      subscriptions: true,
    },
  });
}

export async function getEndpointsForEvent(eventType: string) {
  return prisma.webhookEndpoint.findMany({
    where: {
      isActive: true,
      subscriptions: {
        some: {
          eventType,
        },
      },
    },
  });
}

export async function createWebhookEndpoint(
  url: string,
  secret?: string,
  subscriptions: string[] = [],
) {
  const existingEndpoint = await prisma.webhookEndpoint.findFirst({
    where: { url },
  });

  if (existingEndpoint) {
    throw new Error("ENDPOINT_ALREADY_EXISTS");
  }

  const actualSecret = secret || crypto.randomBytes(24).toString("hex");
  const { encrypted, iv, tag } = encryptSecret(actualSecret);

  return prisma.$transaction(async (tx) => {
    const endpoint = await tx.webhookEndpoint.create({
      data: {
        url,
        secretEncrypted: encrypted,
        secretIv: iv,
        secretTag: tag,
        isActive: true,
      },
    });

    if (subscriptions.length > 0) {
      await tx.endpointSubscription.createMany({
        data: subscriptions.map((eventType) => ({
          endpointId: endpoint.id,
          eventType,
        })),
      });
    }

    // Return the endpoint along with the raw secret so the user can copy it once on creation
    return {
      id: endpoint.id,
      url: endpoint.url,
      isActive: endpoint.isActive,
      createdAt: endpoint.createdAt,
      rawSecret: actualSecret,
      subscriptions: subscriptions.map((eventType) => ({ eventType })),
    };
  });
}

export async function updateWebhookEndpoint(
  id: string,
  data: {
    url?: string | undefined;
    isActive?: boolean | undefined;
    subscriptions?: string[] | undefined;
  },
) {
  return prisma.$transaction(async (tx) => {
    const current = await tx.webhookEndpoint.findUnique({ where: { id } });
    if (!current) {
      throw new Error("ENDPOINT_NOT_FOUND");
    }

    if (data.url !== undefined) {
      const existingEndpoint = await tx.webhookEndpoint.findFirst({
        where: {
          url: data.url,
          id: { not: id },
        },
      });

      if (existingEndpoint) {
        throw new Error("ENDPOINT_ALREADY_EXISTS");
      }
    }

    const updateData: any = {};
    if (data.url !== undefined) updateData.url = data.url;
    if (data.isActive !== undefined) updateData.isActive = data.isActive;

    const endpoint = await tx.webhookEndpoint.update({
      where: { id },
      data: updateData,
    });

    if (data.subscriptions !== undefined) {
      // Delete existing subscriptions
      await tx.endpointSubscription.deleteMany({
        where: { endpointId: id },
      });

      // Create new subscriptions
      if (data.subscriptions.length > 0) {
        await tx.endpointSubscription.createMany({
          data: data.subscriptions.map((eventType) => ({
            endpointId: id,
            eventType,
          })),
        });
      }
    }

    return tx.webhookEndpoint.findUnique({
      where: { id },
      select: {
        id: true,
        url: true,
        isActive: true,
        rotatedAt: true,
        createdAt: true,
        subscriptions: true,
      },
    });
  });
}

export async function rotateEndpointSecret(
  id: string,
  newSecret?: string | undefined,
) {
  const endpoint = await prisma.webhookEndpoint.findUnique({
    where: { id },
  });
  if (!endpoint) {
    throw new Error("ENDPOINT_NOT_FOUND");
  }

  const actualSecret = newSecret || crypto.randomBytes(24).toString("hex");
  const { encrypted, iv, tag } = encryptSecret(actualSecret);

  const updatedEndpoint = await prisma.webhookEndpoint.update({
    where: { id },
    data: {
      previousSecretEncrypted: endpoint.secretEncrypted,
      previousSecretIv: endpoint.secretIv,
      previousSecretTag: endpoint.secretTag,
      secretEncrypted: encrypted,
      secretIv: iv,
      secretTag: tag,
      rotatedAt: new Date(),
    },
  });

  return {
    id: updatedEndpoint.id,
    url: updatedEndpoint.url,
    isActive: updatedEndpoint.isActive,
    rotatedAt: updatedEndpoint.rotatedAt,
    createdAt: updatedEndpoint.createdAt,
    rawSecret: actualSecret,
  };
}

export async function deleteWebhookEndpoint(id: string) {
  const endpoint = await prisma.webhookEndpoint.findUnique({
    where: { id },
  });

  if (!endpoint) {
    throw new Error("ENDPOINT_NOT_FOUND");
  }

  const deliveryCount = await prisma.delivery.count({
    where: { endpointId: id },
  });

  if (deliveryCount > 0) {
    throw new Error("CANNOT_DELETE_HAS_DELIVERIES");
  }

  return prisma.webhookEndpoint.delete({
    where: { id },
  });
}
