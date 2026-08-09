import { Body, Controller, Param, Post } from '@nestjs/common';
import { PushService } from './push.service';
import { SubscribePushDto, UnsubscribePushDto } from './push.dto';

@Controller('push')
export class PushController {
  constructor(private readonly service: PushService) {}

  @Post('subscribe')
  subscribe(@Body() dto: SubscribePushDto) {
    return this.service.guardarSuscripcion(dto);
  }

  @Post('unsubscribe')
  unsubscribe(@Body() dto: UnsubscribePushDto) {
    return this.service.eliminarSuscripcion(dto.endpoint);
  }

  // TEMPORAL: para verificar manualmente que el envío de push funciona de punta a
  // punta sin esperar al cron de las 9am. Manda un push de prueba solo al DNI
  // indicado (no toca la lógica de vencimientos ni a otros socios). Sacar este
  // endpoint una vez confirmado que anda.
  @Post('test/:dni')
  test(@Param('dni') dni: string) {
    return this.service.enviarNotificacion(dni, {
      title: 'GoodLife - Prueba',
      body: 'Si ves esto, las notificaciones push funcionan correctamente.',
    });
  }
}
