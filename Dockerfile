FROM python:3.12-alpine

WORKDIR /app
COPY server/app.py /app/app.py
COPY server/web /app/web

VOLUME ["/app/data"]
EXPOSE 7870

ENV FAMILY_HUB_CONFIG=/app/config.json
CMD ["python3", "/app/app.py"]
