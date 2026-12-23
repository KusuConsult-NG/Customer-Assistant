#!/usr/bin/env node
'use strict';
/**
 * Disconnects the ElevenLabs agent from the contact centre, so a clean one can
 * be created. That agent is the BACKUP LINE: until a new one is connected the
 * dashboard and the API treat the agency as having none.
 *
 *   node scripts/clear-agent-id.js            # report only
 *   node scripts/clear-agent-id.js --apply    # disconnect it
 */
const path = require('path');
const ROOT = path.join(__dirname, '..');

async function clearAgentId(prisma, apply, say = console.log) {
  const org = await prisma.organization.findFirst({ where: { slug: 'plaschema' } });
  if (!org) throw new Error('Org plaschema not found');
  say(`Found org: ${org.name} (${org.id})`);
  if (!apply) {
    const connected = await prisma.hostedAgentConfig.count({ where: { organizationId: org.id, agentId: { not: null } } });
    say(`${connected} connected backup agent(s). Report only: nothing changed.`);
    say('--apply disconnects the ElevenLabs backup line until a new agent is connected.');
    return;
  }
  const result = await prisma.hostedAgentConfig.updateMany({ where: { organizationId: org.id }, data: { agentId: null } });
  say(`✓ Cleared agentId for ${result.count} config(s). Ready for clean recreate.`);
}

module.exports = { clearAgentId };

if (require.main === module) {
  require(path.join(ROOT, 'apps', 'api', 'dist', 'config', 'load-env.js'));
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient();
  clearAgentId(prisma, process.argv.includes('--apply'))
    .catch((e) => {
      console.error(e.message);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
