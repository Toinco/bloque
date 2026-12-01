// Maneja quién puede usar Bloque (lo mismo que Ajustes → Invitados en la app).
//
//   npm run invitar -- "Nombre"   crea un código para esa persona
//   npm run quitar -- "Nombre"    le quita el acceso (su Bloque se bloquea)
//   npm run admin -- "Nombre"     lo hace admin (puede cambiar todo)
//   npm run miembro -- "Nombre"   le saca el admin (solo mira y prende)
//   npm run invitados             lista quién tiene acceso

const { Invites } = require('../src/main/core/invites');

async function main() {
  const [action, ...rest] = process.argv.slice(2);
  const name = rest.join(' ').trim();
  const invites = new Invites();
  if (action === 'invitar') {
    const { nombre, code } = await invites.add(name);
    console.log(`\nCódigo de ${nombre}:  ${code}\n\nPasáselo junto con la app. Lo pone una sola vez al abrir Bloque.`);
  } else if (action === 'quitar') {
    const nombre = await invites.remove(name);
    console.log(`${nombre} ya no puede usar Bloque (se le bloquea en unos minutos, o al volver a abrirla).`);
  } else if (action === 'admin' || action === 'miembro') {
    const { nombre, admin } = await invites.setAdmin(name, action === 'admin');
    console.log(admin ? `${nombre} ahora es admin.` : `${nombre} ahora es miembro: puede mirar y prender el server.`);
  } else {
    const list = await invites.list();
    if (!list.length) console.log('Todavía no invitaste a nadie: npm run invitar -- "Nombre"');
    for (const i of list) console.log(`  ${(i.nombre + (i.owner ? ' (dueño)' : i.admin ? ' (admin)' : '')).padEnd(20)} ${i.code || '(código en otra compu)'}   desde ${i.desde}`);
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
