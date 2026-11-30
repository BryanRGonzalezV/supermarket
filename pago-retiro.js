/* SuperMarkNet — extensión del flujo de pago. Cargar después del script original. */
'use strict';
(function () {
  const accionesPago = new Set();
  const detalleOriginal = orderDetail;
  const sesionOriginal = startSession;
  const adminOriginal = admin;
  const payKey = () => 'supermarknet_pago_pendiente_' + state.user?.usuarioId;

  async function llamarPago(body) {
    const {data,error} = await db.functions.invoke('crear-pago',{body});
    if (error) {
      let mensaje = error.message;
      try { mensaje = (await error.context.json()).error || mensaje; } catch {}
      throw Error(mensaje);
    }
    return data;
  }

  function seleccionarEfectivo() {
    const radio = document.querySelector('input[name="pay"][value="Efectivo en Tienda"]');
    if (radio) { radio.checked = true; paymentChoice(); }
  }

  createOrder = async function(e) {
    e.preventDefault();
    await busy(e.target,async()=>{
      if(!cartValid()) throw Error('Revisa el stock antes de continuar.');
      let metodo = $('input[name=pay]:checked').value;
      const fecha = $('#pickupDate').value+'T'+$('#pickupTime').value+':00-04:00';
      const telefono = $('#pickupPhone').value;
      const items = [...state.cart].map(([id,cantidad])=>({id,cantidad}));
      if(new Date(fecha)<=new Date()) throw Error('Selecciona una fecha y hora futuras.');
      if(metodo!=='Efectivo en Tienda') {
        let listo=false;
        try { listo=(await llamarPago({comprobar:true}))?.listo===true; } catch {}
        if(!listo) {
          if(!window.confirm('El formulario de tarjeta no está disponible. ¿Deseas registrar el pedido y pagar en efectivo al retirar?')) {
            toast('Puedes elegir Efectivo al retirar cuando lo desees.'); return;
          }
          metodo='Efectivo en Tienda'; seleccionarEfectivo();
        }
      }
      if(!state.requestId) {state.requestId=crypto.randomUUID();localStorage.setItem('supermarknet_request_'+state.user.usuarioId,state.requestId);}
      const o=await rpc('sm_crear_pedido',{p_items:items,p_fecha:fecha,p_metodo:metodo,p_telefono:telefono,p_solicitud:state.requestId});
      state.lastOrder=o.pedidoId;state.lastReceipt=o;state.selectedOrder=o.pedidoId;
      state.cart.clear();saveCart();clearRequest();
      await refreshData();go('pedidos');
      // Comprueba el método real: una solicitud idempotente podría devolver un pedido previo.
      let pago;
      try {pago=await result(db.from('Pagos').select('MetodoPago,Estado').eq('PedidoId',o.pedidoId).single());}
      catch {toast('Pedido registrado. Consulta su método de pago en Mis pedidos.');return;}
      if(pago.MetodoPago==='Efectivo en Tienda') {go('confirmacion');toast('Pedido registrado. Pagarás al retirar.','success');}
      else if(pago.Estado==='Pendiente' && metodo!=='Efectivo en Tienda') await payOrder(o.pedidoId);
      else if(pago.Estado==='Pendiente') toast('El pedido existente aún tiene tarjeta pendiente. Usa Cambiar a efectivo al retirar.');
      else toast('Consulta el estado del pedido en Mis pedidos.');
    });
  };

  payOrder = async function(id) {
    if(accionesPago.has(id))return;
    accionesPago.add(id);
    try {
      const data=await llamarPago({pedidoId:id});
      if(!data?.url)throw Error('No se recibió el formulario de pago.');
      const url=new URL(data.url);
      if(url.protocol!=='https:'||url.hostname!=='checkout.stripe.com')throw Error('URL de pago inválida.');
      try{localStorage.setItem(payKey(),String(id));}catch{}
      location.assign(url.href);
    } catch(e) {
      toast('Pago pendiente: '+e.message+' Puedes cambiar a efectivo desde Mis pedidos.','error');
      state.selectedOrder=id;go('pedidos');
    } finally {accionesPago.delete(id);}
  };

  window.cambiarPagoEfectivo = async function(id) {
    if(accionesPago.has(id))return;
    if(!window.confirm('¿Confirmas cambiar este pedido a efectivo al retirar? Si existe un formulario de tarjeta, se cerrará antes de cambiar el método.'))return;
    accionesPago.add(id);render();
    try {
      const data=await llamarPago({pedidoId:id,cambiarAEfectivo:true});
      if(data?.efectivo!==true)throw Error('El cambio todavía no fue confirmado.');
      try{if(localStorage.getItem(payKey())===String(id))localStorage.removeItem(payKey());}catch{}
      toast('Método actualizado: pagarás en efectivo al retirar.','success');
    } catch(e){toast(e.message,'error');}
    finally{accionesPago.delete(id);state.selectedOrder=id;await refreshData();if(state.page==='pedidos')render();}
  };

  orderDetail = function(o) {
    const original=detalleOriginal(o);
    if(o.estado!=='Solicitado'||o.pago?.Estado!=='Pendiente'||!['Tarjeta de Credito','Tarjeta de Debito'].includes(o.pago?.MetodoPago))return original;
    const button=`<button class="btn primary" onclick="payOrder(${o.pedidoId})">Completar pago con tarjeta</button>`;
    const disable=accionesPago.has(o.pedidoId)?'disabled':'';
    const replacement=`<div class="pay-box"><p class="small muted">Si no puedes completar el formulario de tarjeta, conserva este pedido y paga en efectivo al retirar.</p><div class="row" style="flex-wrap:wrap;gap:8px"><button class="btn primary" ${disable} onclick="payOrder(${o.pedidoId})">Completar pago con tarjeta</button><button class="btn secondary" ${disable} onclick="cambiarPagoEfectivo(${o.pedidoId})">Cambiar a efectivo al retirar</button></div></div>`;
    return original.includes(button)?original.replace(button,replacement):original.replace('</section>',replacement+'</section>');
  };

  // Al volver desde Stripe, selecciona el pedido que abrió el formulario.
  startSession = async function() {
    const regreso = new URLSearchParams(location.search).has('pago');
    await sesionOriginal();
    if(regreso && state.user && !staff()) {
      let id;try{id=Number(localStorage.getItem(payKey()));}catch{}
      if(Number.isInteger(id)&&state.orders.some(o=>o.pedidoId===id))state.selectedOrder=id;
      go('pedidos');
    }
  };

  // Conserva el panel existente; muestra el método junto al estado del pago.
  admin = function() {
    let html=adminOriginal();
    for(const o of state.orders){
      const old=`<td>${money(o.total)}</td><td>${esc(o.pago?.Estado||'—')}</td>`;
      const updated=`<td>${money(o.total)}</td><td>${esc(o.pago?.Estado||'—')}<br><small>${esc(o.pago?.MetodoPago==='Efectivo en Tienda'?'Efectivo al retirar':o.pago?.MetodoPago||'—')}</small></td>`;
      // Se reemplaza en el mismo orden de renderizado para mantener la asociación a cada fila.
      html=html.replace(old,updated);
    }
    return html;
  };
})();
