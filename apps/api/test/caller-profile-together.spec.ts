/**
 * 22 Dec 2026: the line's voice check saves "man" or "woman" about when the
 * caller gives their name or place, and each save wrote the whole record of
 * details back. Saved together, one was lost in 39 of 40 tries.
 */
import { prisma } from '@ace/database';
import { AgentToolsService } from '../src/agent-tools/agent-tools.service';

describe('details saved at the same moment are all kept', () => {
  let organizationId: string;
  const service: any = Object.create(AgentToolsService.prototype);
  service.agencyNumbers = async () => [];
  service.failed = (_: string, e: unknown) => {
    throw e;
  };
  beforeAll(async () => {
    organizationId = (await prisma.organization.create({ data: { name: 'Together', slug: `together-${Date.now()}` } })).id;
  });
  afterAll(async () => {
    await prisma.organization.delete({ where: { id: organizationId } });
  });

  it('for a caller on file, and for one ringing for the first time', async () => {
    for (let i = 0; i < 20; i++) {
      const phoneNumber = `+23480311${10_000 + i}`;
      if (i % 2) await service.updateCallerProfile(organizationId, { phoneNumber, occupation: 'Farmer' });
      const saves = await Promise.all([
        service.updateCallerProfile(organizationId, { phoneNumber, fullName: 'Joy' }),
        service.updateCallerProfile(organizationId, { phoneNumber, community: 'Rantya' }),
        service.updateCallerProfile(organizationId, { phoneNumber, gender: 'female', genderSource: 'voice' }),
      ]);
      expect(saves.every((r: any) => r.ok)).toBe(true);
      const contact = await prisma.contact.findFirstOrThrow({ where: { organizationId, phoneNumber } });
      expect(contact.fullName).toBe('Joy');
      // One word: marked for a staff check, which must not be lost either.
      expect(contact.metadata).toMatchObject({ community: 'Rantya', gender: 'female', nameNeedsCheck: true, ...(i % 2 ? { occupation: 'Farmer' } : {}) });
    }
  });
});
