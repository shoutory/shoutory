"""Creates a post, schedules it and reads its status, with the SDK, against the server the test runs."""

import json
import os

from shoutory import Shoutory

client = Shoutory(server=os.environ["SHOUTORY_SERVER"], api_key=os.environ["SHOUTORY_API_KEY"])
workspace = os.environ["SHOUTORY_WORKSPACE"]
created = client.create_post(
    workspace_id=workspace,
    body={
        "draft": {
            "variants": [
                {
                    "channel_id": os.environ["SHOUTORY_CHANNEL"],
                    "locale": None,
                    "post_type": "text",
                    "text": "hello from the Python SDK",
                    "parts": [],
                    "settings": {},
                    "media": [],
                }
            ]
        }
    },
)
post = created["data"]["id"]
scheduled = client.schedule_post(
    workspace_id=workspace, post_id=post, body={"local_due": "2099-01-05T09:00", "due_tz": "UTC"}
)
found = client.get_post(workspace_id=workspace, post_id=post)
print(json.dumps({"post": post, "outcome": scheduled["data"]["outcome"], "state": found["data"]["state"]}))
