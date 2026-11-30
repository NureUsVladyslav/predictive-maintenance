# Сервіс моделі (порт 8000) і імітатор датчиків (порт 8100): один образ, різні команди запуску в docker-compose.yml.
FROM python:3.12-slim
WORKDIR /app
COPY docker/requirements-services.txt docker/requirements-services.txt
# CPU-збірка PyTorch: у кілька разів менша за стандартну (з підтримкою відеокарти)
RUN pip install --no-cache-dir torch==2.15.0 --index-url https://download.pytorch.org/whl/cpu \
 && pip install --no-cache-dir -r docker/requirements-services.txt
COPY ml ml
COPY model-service model-service
COPY simulator simulator
# Навчена модель (ml/artifacts) і підготовлені дані (data/processed) монтуються томами, у образ не копіюються
ENV PYTHONUNBUFFERED=1
